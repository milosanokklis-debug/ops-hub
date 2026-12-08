import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { call, deviceReq, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleRow, resetConsoles } from "./console-helpers";

// v3.22: only judgment events wake the console within the 20 s / 120 s debounce; the rest wait BATCH_MS (15 min);
// device flags (devops, stalled, question) never reach it.
const MIN = 60_000;

let n = 0;
async function job(state = "building"): Promise<string> {
  const id = `cw-job-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
     VALUES (?, 'work', 'owner/cw', ?, 'Wake job', 'p', ?, ?, 0, ?, ?, 'v3')`,
  ).bind(id, `src/${id}`, id, state, at, at).run();
  return id;
}
const event = (type: string, subject: string, data: unknown, msAgo: number, actor = "device:x") =>
  env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, ?, ?, ?, ?)")
    .bind(new Date(Date.now() - msAgo).toISOString(), actor, type, subject, JSON.stringify(data)).run();
async function flag(jobId: string, kind: string, msAgo: number, type = "flag.set") {
  const fid = `f-${kind}-${jobId}-${type}`;
  if (type === "flag.set") {
    await env.DB.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, ?, ?, 'why', 'device:x', ?)")
      .bind(fid, jobId, kind, new Date().toISOString()).run();
  }
  await event(type, fid, { job_id: jobId, kind }, msAgo);
}
const messagesFor = async (jobId: string) =>
  (await env.DB.prepare("SELECT body FROM console_messages WHERE json_extract(body, '$.job_id') = ? ORDER BY seq").bind(jobId)
    .all<{ body: string }>()).results.map((m) => JSON.parse(m.body) as Record<string, unknown>);

let w: TestDevice;
const pending = async () => ((await (await call(await deviceReq(w, "GET", "/console/pending"))).json()) as { turn: string | null }).turn;
const claim = async () => {
  const r = await call(await deviceReq(w, "POST", "/console/claim", {}));
  return r.status === 204 ? null : ((await r.json()) as { kind: string });
};

beforeEach(async () => {
  await resetConsoles();
  w = await makeDevice("work");
});

describe("console wake rules (v3.22)", () => {
  it("device devops, stalled and question flags, set or cleared, add no console message", async () => {
    const id = await job();
    for (const kind of ["devops", "stalled", "question"]) {
      await flag(id, kind, 5 * MIN);
      await flag(id, kind, 5 * MIN, "flag.cleared");
    }
    expect(await messagesFor(id)).toEqual([]);
    expect(await pending()).toBeNull();
    expect((await consoleRow("work"))?.events_waiting).toBe(0);
  });

  it("a job.claimed is batched: no turn after 2 min, an event turn after 15 min", async () => {
    const id = await job();
    await event("job.claimed", id, { state: "building", attempts: 1 }, 2 * MIN);
    expect(await pending()).toBeNull();
    expect((await messagesFor(id))[0]).toMatchObject({ type: "job.claimed", urgent: false });
    await resetConsoles();
    await event("job.claimed", id, { state: "building", attempts: 1 }, 15 * MIN);
    expect(await pending()).toBe("event");
  });

  const urgent: [string, string, (id: string) => Promise<unknown>][] = [
    ["job.qualified", "awaiting_approval", (id) => event("job.qualified", id, { state: "awaiting_approval", attempts: 0 }, 25_000)],
    ["needs_answers question", "needs_answers", (id) => event("question.asked", `q-${id}`, { job_id: id }, 25_000)],
    ["helpmee flag", "building", (id) => flag(id, "helpmee", 25_000)],
    ["job.failed", "failed", (id) => event("job.failed", id, { state: "failed", attempts: 1 }, 25_000)],
    ["dead job", "dead", (id) => event("job.lease_expired", id, { state: "dead", attempts: 3 }, 25_000)],
  ];
  for (const [name, state, fire] of urgent) {
    it(`a ${name} wakes the console after 20 s`, async () => {
      const id = await job(state);
      await fire(id);
      expect((await messagesFor(id))[0]).toMatchObject({ urgent: true });
      expect(await pending()).toBe("event");
    });
  }

  it("a steven question on a building job is not urgent", async () => {
    const id = await job();
    await event("question.asked", `q-${id}`, { job_id: id }, 25_000);
    expect(await pending()).toBeNull();
  });

  it("a stop or a claim recomputes the urgent marker", async () => {
    const id = await job("failed");
    await event("job.failed", id, { state: "failed", attempts: 1 }, 25_000);
    expect((await consoleRow("work"))?.urgent_waiting_at).toBeTruthy();
    await personCall("POST", "/consoles/work/stop", {});
    expect((await consoleRow("work"))?.urgent_waiting_at).toBeNull();
    expect(await pending()).toBeNull();
    await event("job.failed", id, { state: "failed", attempts: 1 }, 25_000);
    expect((await claim())?.kind).toBe("event");
    expect((await consoleRow("work"))?.urgent_waiting_at).toBeNull();
  });

  it("v3.58 with terminal 2 open, a due event wakes terminal 1 only and its event turn is claimed on terminal 1", async () => {
    await personCall("POST", "/consoles/work/terminals", {});
    const id = await job();
    await event("job.claimed", id, { state: "building", attempts: 1 }, 15 * MIN);
    const r = (await (await call(await deviceReq(w, "GET", "/console/pending"))).json()) as { terminals: { terminal: number; turn: string | null }[] };
    expect(r.terminals).toEqual([expect.objectContaining({ terminal: 1, turn: "event" }), expect.objectContaining({ terminal: 2, turn: null })]);
    expect((await call(await deviceReq(w, "POST", "/console/claim", { terminal: 2 }))).status).toBe(204);
    const c = (await (await call(await deviceReq(w, "POST", "/console/claim", {}))).json()) as { kind: string; terminal: number };
    expect(c).toMatchObject({ kind: "event", terminal: 1 });
  });
});
