import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall } from "./helpers";

const db = env.DB;
let n = 0;
const PROOF = [{ kind: "cmd", command: "opsctl stats", exit: 0, excerpt: "cost_usd 4.10" }];

async function finding(): Promise<string> {
  const r = await personCall("POST", "/admin/findings", { auditor: "agent-audit", target: "agent:ops-builder", kind: "cost", fingerprint: `fp-${++n}`, summary: "s", proof: PROOF });
  return ((await r.json()) as { id: string }).id;
}
const fix = (extra: Record<string, unknown> = {}) => ({
  repo: "milosanokklis-debug/ops-controller", title: "Trim the builder prompt", prompt: "Make the builder cheaper", handoff: "# Handoff\nDo X.",
  agent: "ops-builder", tier: "sonnet", ...extra,
});

describe("fix jobs (v3.42)", () => {
  it("creates one approved auto-drive hub job with the handoff, agent and tier, which an approved-stage claim picks", async () => {
    const hub = await makeDevice("hub");
    const id = await finding();
    const r = await deviceCall(hub, "POST", `/admin/findings/${id}/fix`, fix({ related_repos: ["milosanokklis-debug/ops-hub"], brief: "cheaper builder" }));
    expect(r.status).toBe(201);
    const out = (await r.json()) as { finding: { fix_job_id: string; state: string }; job: Record<string, unknown> };
    expect(out.finding.state).toBe("fixing");
    expect(out.job).toMatchObject({
      id: out.finding.fix_job_id, lane: "hub", state: "approved", drive: "auto", flow: "v3", handoff: "# Handoff\nDo X.", agent: "ops-builder",
      tier: "sonnet", mode: "light", brief: "cheaper builder", created_by: `device:${hub.id}`, idempotency_key: `finding:${id}:fix:1`,
      repos: ["milosanokklis-debug/ops-controller", "milosanokklis-debug/ops-hub"], auditor: null, project_role: null,
    });
    expect(await countRows("events", "subject_id = ? AND type = 'job.created'", out.finding.fix_job_id)).toBe(1);
    const c = await deviceCall(hub, "POST", "/queue/claim", { stage: "approved" });
    expect(c.status).toBe(200);
    expect(await c.json()).toMatchObject({ id: out.finding.fix_job_id, state: "building" });
  });

  it("answers 409 duplicate for a second fix while the first is open, and allows a new one after it died", async () => {
    const id = await finding();
    expect((await personCall("POST", `/admin/findings/${id}/fix`, fix({ mode: "critical" }))).status).toBe(201);
    const r = await personCall("POST", `/admin/findings/${id}/fix`, fix());
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe("duplicate");
    await db.prepare("UPDATE jobs SET state = 'dead' WHERE id = (SELECT fix_job_id FROM findings WHERE id = ?)").bind(id).run();
    const again = await personCall("POST", `/admin/findings/${id}/fix`, fix());
    expect(again.status).toBe(201);
    expect(((await again.json()) as { job: { idempotency_key: string } }).job.idempotency_key).toBe(`finding:${id}:fix:2`);
  });

  it("validates with dry_run and writes nothing", async () => {
    const id = await finding();
    const jobs = await countRows("jobs");
    const r = await personCall("POST", `/admin/findings/${id}/fix`, fix({ dry_run: true }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ dry_run: true, job: { lane: "hub", state: "approved", drive: "auto", agent: "ops-builder", tier: "sonnet", handoff: "# Handoff\nDo X." } });
    expect(await countRows("jobs")).toBe(jobs);
    expect(await db.prepare("SELECT state, fix_job_id FROM findings WHERE id = ?").bind(id).first()).toEqual({ state: "open", fix_job_id: null });
    expect((await personCall("POST", `/admin/findings/${id}/fix`, fix({ dry_run: true, agent: "agent-audit" }))).status).toBe(422);
  });

  it("v3.52: validates a dry-run fix on an unknown finding (the self-test) and still 404s a real one", async () => {
    const jobs = await countRows("jobs");
    const r = await personCall("POST", "/admin/findings/selftest/fix", fix({ dry_run: true }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ dry_run: true, finding: null, job: { lane: "hub", state: "approved", agent: "ops-builder", idempotency_key: "finding:selftest:fix:1" } });
    expect(await countRows("jobs")).toBe(jobs);
    expect((await personCall("POST", "/admin/findings/selftest/fix", fix({ dry_run: true, related_repos: ["someone/else"] }))).status).toBe(403);
    expect((await personCall("POST", "/admin/findings/selftest/fix", fix({ dry_run: true, tier: "haiku" }))).status).toBe(422);
    expect((await personCall("POST", "/admin/findings/selftest/fix", fix())).status).toBe(404);
  });

  it("refuses a repo outside hub_repos (403 not_hub_repo), a bad body (422), an unknown finding (404) and a personal device (403)", async () => {
    const id = await finding();
    const r = await personCall("POST", `/admin/findings/${id}/fix`, fix({ repo: "someone/else" }));
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("not_hub_repo");
    expect((await personCall("POST", `/admin/findings/${id}/fix`, fix({ dry_run: true, related_repos: ["someone/else"] }))).status).toBe(403);
    expect((await personCall("POST", `/admin/findings/${id}/fix`, fix({ tier: "haiku" }))).status).toBe(422);
    expect((await personCall("POST", `/admin/findings/${id}/fix`, fix({ handoff: undefined }))).status).toBe(422);
    expect((await personCall("POST", "/admin/findings/nope/fix", fix())).status).toBe(404);
    expect((await deviceCall(await makeDevice("personal"), "POST", `/admin/findings/${id}/fix`, fix())).status).toBe(403);
  });

  it("approval owner: the job waits in awaiting_approval, PLAN drive, which only the owner approves", async () => {
    const hub = await makeDevice("hub");
    const id = await finding();
    const r = await deviceCall(hub, "POST", `/admin/findings/${id}/fix`, fix({ approval: "owner", mode: "critical" }));
    expect(r.status).toBe(201);
    const out = (await r.json()) as { finding: { fix_job_id: string; state: string }; job: Record<string, unknown> };
    expect(out.finding.state).toBe("fixing");
    expect(out.job).toMatchObject({
      id: out.finding.fix_job_id, lane: "hub", state: "awaiting_approval", drive: "plan", flow: "v3", handoff: "# Handoff\nDo X.", agent: "ops-builder",
      tier: "sonnet", mode: "critical", brief: "Trim the builder prompt",
    });
    const denied = await deviceCall(hub, "POST", `/jobs/${out.finding.fix_job_id}/approve`, {});
    expect(denied.status).toBe(403);
    expect(await db.prepare("SELECT state FROM jobs WHERE id = ?").bind(out.finding.fix_job_id).first()).toEqual({ state: "awaiting_approval" });
    expect((await personCall("POST", `/jobs/${out.finding.fix_job_id}/approve`, {})).status).toBe(200);
    expect(await db.prepare("SELECT state FROM jobs WHERE id = ?").bind(out.finding.fix_job_id).first()).toEqual({ state: "approved" });
  });

  it("approval owner: a dry run reports the waiting PLAN job; a bad approval value is refused", async () => {
    const id = await finding();
    const r = await personCall("POST", `/admin/findings/${id}/fix`, fix({ dry_run: true, approval: "owner" }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ dry_run: true, job: { state: "awaiting_approval", drive: "plan" } });
    for (const approval of ["auto", "", null, 1]) expect((await personCall("POST", `/admin/findings/${id}/fix`, fix({ approval }))).status).toBe(422);
    expect(await db.prepare("SELECT state, fix_job_id FROM findings WHERE id = ?").bind(id).first()).toEqual({ state: "open", fix_job_id: null });
  });

  it("approval owner: a rejected or cancelled handoff frees its finding to be filed again", async () => {
    for (const end of ["reject", "cancel"] as const) {
      const fp = `fp-free-${end}`;
      const f1 = await personCall("POST", "/admin/findings", { auditor: "agent-improver", target: "agent:ops-builder", kind: "cost", fingerprint: fp, summary: "s", proof: PROOF });
      const id = ((await f1.json()) as { id: string }).id;
      const r = await personCall("POST", `/admin/findings/${id}/fix`, fix({ approval: "owner" }));
      const jobId = ((await r.json()) as { job: { id: string } }).job.id;
      expect((await personCall("POST", `/admin/findings/${id}/fix`, fix({ approval: "owner" }))).status).toBe(409);
      expect((await personCall("POST", `/jobs/${jobId}/${end}`, end === "reject" ? { note: "not worth it" } : {})).status).toBe(200);
      expect((await personCall("POST", `/admin/findings/${id}/fix`, fix({ approval: "owner" }))).status).toBe(201);
    }
  });
});

describe("fix jobs need a proven finding (v3.79)", () => {
  it("answers 409 finding_unproven for a finding stored without a proof, and writes nothing", async () => {
    const id = `old-${++n}`;
    const at = "2026-12-01T10:00:00.000Z";
    await db.prepare(`INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, created_by, created_at, updated_at)
      VALUES (?1, 'agent-audit', 'agent:ops-builder', 'cost', ?1, 's', 'person', ?2, ?2)`).bind(id, at).run();
    const r = await personCall("POST", `/admin/findings/${id}/fix`, fix());
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe("finding_unproven");
    expect(await countRows("jobs", "substr(idempotency_key, 1, length(?1)) = ?1", `finding:${id}:fix:`)).toBe(0);
  });
});
