import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Job { id: string; state: string; handoff: string | null; handoff_at: string | null }

const QUALIFY = { brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
let seq = 0;

beforeEach(() => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run());

const post = (d: TestDevice, id: string, op: string, b?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, b);
const read = async (id: string) => (await (await personCall("GET", `/jobs/${id}`)).json()) as Job;
const lastQualifiedAt = async (id: string) =>
  (await env.DB.prepare("SELECT at FROM events WHERE subject_id = ? AND type = 'job.qualified' ORDER BY id DESC LIMIT 1").bind(id).first<{ at: string }>())!.at;

async function draft(): Promise<string> {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  const r = await personCall("POST", "/jobs", { lane: "work", repo: "owner/ho", path: `src/${n}`, title: "t", prompt: "p", idempotency_key: `ho-${n}`, flow: "v3" });
  return ((await r.json()) as Job).id;
}

async function claim(d: TestDevice, stage: string) {
  expect((await deviceCall(d, "POST", "/queue/claim", { stage })).status).toBe(200);
}

describe("job handoff_at", () => {
  it("a draft reads handoff and handoff_at null", async () => {
    const j = await read(await draft());
    expect([j.handoff, j.handoff_at]).toEqual([null, null]);
  });

  it("a revised handoff replaces the old one; handoff_at is the second qualify time in awaiting_approval, building and done", async () => {
    const d = await makeDevice("work");
    const id = await draft();
    expect((await personCall("POST", `/jobs/${id}/submit`)).status).toBe(200);
    await claim(d, "qualifying");
    expect((await post(d, id, "qualify", { ...QUALIFY, handoff: "A" })).status).toBe(200);
    const first = await read(id);
    expect(first.handoff).toBe("A");
    expect(first.handoff_at).toBe(await lastQualifiedAt(id));

    expect((await personCall("POST", `/jobs/${id}/reject`, { note: "change it" })).status).toBe(200);
    const rejected = await read(id);
    expect([rejected.state, rejected.handoff, rejected.handoff_at]).toEqual(["qualifying", "A", first.handoff_at]);
    await new Promise((r) => setTimeout(r, 5));
    await claim(d, "qualifying");
    expect((await post(d, id, "qualify", { ...QUALIFY, handoff: "B" })).status).toBe(200);
    const at = await lastQualifiedAt(id);
    expect(at > first.handoff_at!).toBe(true);

    const seen = [await read(id)];
    expect((await personCall("POST", `/jobs/${id}/approve`, {})).status).toBe(200);
    await claim(d, "approved");
    seen.push(await read(id));
    expect((await post(d, id, "complete", { result: "done" })).status).toBe(200);
    seen.push(await read(id));
    expect(seen.map((j) => [j.state, j.handoff, j.handoff_at])).toEqual([
      ["awaiting_approval", "B", at],
      ["building", "B", at],
      ["done", "B", at],
    ]);
  });

  it("a fix job created with a handoff carries handoff_at", async () => {
    const f = await personCall("POST", "/admin/findings", { auditor: "agent-audit", target: "agent:ops-builder", kind: "cost", fingerprint: `ho-fp-${crypto.randomUUID()}`, summary: "s", proof: [{ kind: "ref", ref: "agents/ops-builder.md:12" }] });
    const finding = ((await f.json()) as { id: string }).id;
    const r = await personCall("POST", `/admin/findings/${finding}/fix`, {
      repo: "milosanokklis-debug/ops-controller", title: "Fix", prompt: "p", handoff: "# Handoff\nDo X.", brief: "b", agent: "ops-builder", tier: "sonnet", mode: "light",
    });
    expect(r.status).toBe(201);
    const job = ((await r.json()) as { job: Job }).job;
    expect(job.handoff_at).toEqual(expect.any(String));
    expect((await read(job.id)).handoff_at).toBe(job.handoff_at);
    expect(await countRows("jobs", "id = ? AND handoff_at IS NOT NULL", job.id)).toBe(1);
  });
});
