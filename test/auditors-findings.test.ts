import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

const db = env.DB;
const at = "2026-12-01T10:00:00.000Z";
const PR = "https://github.com/milosanokklis-debug/ops-hub/pull/9";
let n = 0;

const PROOF = [{ kind: "cmd", command: "opsctl stats --agent ops-builder", exit: 0, excerpt: "cost_usd 4.10" }];
const body = (fp: string, extra: Record<string, unknown> = {}) => ({
  auditor: "agent-audit", target: "agent:ops-builder", kind: "cost", fingerprint: fp, summary: "ops-builder spends too much", proof: PROOF, ...extra,
});
const post = (b: unknown) => personCall("POST", "/admin/findings", b);

/** A hub job in `state` set as the fix job of finding `id`. */
async function fixJob(id: string, state: string): Promise<string> {
  const job = `fix-${++n}`;
  await db.batch([
    db.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, pr_url, pr_urls)
      VALUES (?, 'hub', 'milosanokklis-debug/ops-hub', '.', 't', 'p', ?, ?, ?, ?, 'v3', ?, ?)`).bind(job, job, state, at, at, PR, JSON.stringify([PR])),
    db.prepare("UPDATE findings SET fix_job_id = ?, state = 'fixing' WHERE id = ?").bind(job, id),
  ]);
  return job;
}

describe("findings (v3.42)", () => {
  it("creates a finding (201) and returns the open one without a fix job for the same fingerprint (200)", async () => {
    const r = await post(body("fp-a", { metric: { name: "cost_usd", agent: "ops-builder" }, baseline: 1.5 }));
    expect(r.status).toBe(201);
    const f = (await r.json()) as { id: string };
    expect(f).toMatchObject({ state: "open", metric: { name: "cost_usd", agent: "ops-builder" }, baseline: 1.5, fix_job_id: null, after_fix: null });
    const again = await post(body("fp-a"));
    expect(again.status).toBe(200);
    expect(((await again.json()) as { id: string }).id).toBe(f.id);
    expect(await countRows("findings", "fingerprint = 'fp-a'")).toBe(1);
  });

  it("answers 409 duplicate when the fingerprint has an open or merged fix, and creates a new one when the fix died", async () => {
    for (const state of ["approved", "done"]) {
      const f = (await (await post(body(`fp-${state}`))).json()) as { id: string };
      await fixJob(f.id, state);
      const r = await post(body(`fp-${state}`));
      expect(r.status, state).toBe(409);
      expect(((await r.json()) as { error: string }).error).toBe("duplicate");
    }
    const f = (await (await post(body("fp-dead"))).json()) as { id: string };
    await fixJob(f.id, "dead");
    const r = await post(body("fp-dead"));
    expect(r.status).toBe(201);
    expect(((await r.json()) as { id: string }).id).not.toBe(f.id);
  });

  it("refuses an unknown auditor and a bad metric with 422", async () => {
    expect((await post(body("x", { auditor: "nope" }))).status).toBe(422);
    expect((await post(body("x", { metric: { name: "speed" } }))).status).toBe(422);
    expect((await post(body("x", { baseline: "1" }))).status).toBe(422);
    expect((await post({ auditor: "agent-audit" })).status).toBe(422);
  });

  it("returns the target's findings with fix job, PR, notes and the target notes (the auditor's memory)", async () => {
    const hub = await makeDevice("hub");
    const t = "repo:milosanokklis-debug/ops-hub";
    const f = (await (await deviceCall(hub, "POST", "/admin/findings", body("fp-mem", { target: t }))).json()) as { id: string };
    const job = await fixJob(f.id, "review");
    expect((await deviceCall(hub, "POST", `/admin/findings/${f.id}/notes`, { text: "tried caching" })).status).toBe(201);
    expect((await deviceCall(hub, "POST", "/admin/target-notes", { auditor: "hub-audit", target: t, text: "nothing else found" })).status).toBe(201);
    expect((await deviceCall(hub, "POST", "/admin/findings/nope/notes", { text: "x" })).status).toBe(404);
    await post(body("fp-other", { target: "agent:other" }));

    const r = await deviceCall(hub, "GET", `/admin/findings?target=${encodeURIComponent(t)}`);
    expect(r.status).toBe(200);
    const got = (await r.json()) as { findings: Record<string, unknown>[]; target_notes: Record<string, unknown>[] };
    expect(got.findings).toHaveLength(1);
    expect(got.findings[0]).toMatchObject({
      id: f.id, target: t, state: "fixing", notes: [{ text: "tried caching", actor: `device:${hub.id}` }],
      fix_job: { id: job, state: "review", pr_url: PR, pr_urls: [PR] },
    });
    expect(got.target_notes).toMatchObject([{ auditor: "hub-audit", target: t, text: "nothing else found" }]);
    const open = (await (await personCall("GET", "/admin/findings?state=open&auditor=agent-audit")).json()) as { findings: { state: string; fix_job: unknown }[] };
    expect(open.findings.length).toBeGreaterThan(0);
    expect(open.findings.every((x) => x.state === "open" && x.fix_job === null)).toBe(true);
  });

  it("refuses a personal device and a console turn with 403", async () => {
    const p = await makeDevice("personal");
    expect((await deviceCall(p, "POST", "/admin/findings", body("fp-p"))).status).toBe(403);
    expect((await deviceCall(p, "GET", "/admin/findings")).status).toBe(403);
    expect((await deviceCall(p, "POST", "/admin/target-notes", { auditor: "hub-audit", target: "t", text: "x" })).status).toBe(403);
    const hub = await makeDevice("hub");
    expect((await consoleCall(hub, "POST", "/admin/findings", body("fp-c"), await consoleTurn(hub))).status).toBe(403);
  });
});

describe("findings carry a proof (v3.80)", () => {
  const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;

  it("answers 422 proof_required without a proof and proof_too_large over 4000 characters", async () => {
    const { proof: _, ...bare } = body("fp-noproof");
    const r = await post(bare);
    expect(r.status).toBe(422);
    expect(await errorOf(r)).toBe("proof_required");
    expect(await errorOf(await post(body("fp-noproof", { proof: null })))).toBe("proof_required");
    const big = await post(body("fp-big", { proof: [{ kind: "ref", ref: "a.py:1", excerpt: "x".repeat(4100) }] }));
    expect(big.status).toBe(422);
    expect(await errorOf(big)).toBe("proof_too_large");
    for (const proof of [[], [{ kind: "vibes" }], "it works", [{ kind: "link" }], [{ kind: "metric", name: "m", before: {} }], [{ kind: "cmd", command: "x", exit: "0" }], [{ kind: "ref", ref: "a.py:1", excerpt: 5 }], Array.from({ length: 11 }, () => ({ kind: "link", url: "https://x.io" }))]) {
      expect((await post(body("fp-bad", { proof }))).status, JSON.stringify(proof)).toBe(422);
    }
    expect(await countRows("findings", "fingerprint IN ('fp-noproof', 'fp-big', 'fp-bad')")).toBe(0);
  });

  it("stores a valid proof (201) and GET /admin/findings returns it parsed", async () => {
    const r = await post(body("fp-proven", { target: "agent:proven" }));
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ proof: PROOF });
    const list = (await (await personCall("GET", "/admin/findings?target=agent%3Aproven")).json()) as { findings: { proof: unknown }[] };
    expect(list.findings.map((f) => f.proof)).toEqual([PROOF]);
  });

  it("lists an old row stored without a proof with proof: null", async () => {
    await db.prepare(`INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, created_by, created_at, updated_at)
      VALUES ('old-unproven', 'agent-audit', 'agent:old', 'cost', 'fp-old-unproven', 's', 'person', ?1, ?1)`).bind(at).run();
    const list = (await (await personCall("GET", "/admin/findings?target=agent%3Aold")).json()) as { findings: { id: string; proof: unknown }[] };
    expect(list.findings).toEqual([expect.objectContaining({ id: "old-unproven", proof: null })]);
  });

  it("filing an old unproven open finding again with a proof stores the proof on it", async () => {
    await db.prepare(`INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, created_by, created_at, updated_at)
      VALUES ('old-refiled', 'agent-audit', 'agent:old2', 'cost', 'fp-old-refiled', 's', 'person', ?1, ?1)`).bind(at).run();
    const r = await post(body("fp-old-refiled"));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id: "old-refiled", proof: PROOF });
    const again = await post(body("fp-old-refiled", { proof: [{ kind: "link", url: "https://x.io" }] }));
    expect(await again.json()).toMatchObject({ id: "old-refiled", proof: PROOF });
  });
});
