import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Flag { id: string; job_id: string; kind: string; reason: string; set_by: string; set_at: string; cleared_at: string | null; cleared_by: string | null }
interface Question { id: string; text: string; answer: string | null; audience: string; answered_by: string | null }
interface Job { id: string; lane: string; state: string; flags: Flag[]; questions: Question[] }

const OWNER = "person:owner@example.edu";
let seq = 0;
function body(over: Record<string, unknown> = {}) {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/flags", path: `src/${n}`, title: "Build it", prompt: "Add the feature", idempotency_key: `fl-${n}`, flow: "v3", ...over };
}
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "opus", mode: "light", reasoning: "Touches auth." };
const post = (d: TestDevice, id: string, op: string, b?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, b);

async function drain() {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
}

/** A v3 job in building, held by d. */
async function building(d: TestDevice, lane: "work" | "personal" = "work"): Promise<Job> {
  const j = (await (await personCall("POST", "/jobs", body({ lane }))).json()) as Job;
  await personCall("POST", `/jobs/${j.id}/submit`);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  expect((await post(d, j.id, "qualify", QUALIFY)).status).toBe(200);
  await personCall("POST", `/jobs/${j.id}/approve`, {});
  const r = await deviceCall(d, "POST", "/queue/claim", { stage: "approved" });
  expect(r.status).toBe(200);
  return (await r.json()) as Job;
}

const active = (j: Job, kind: string) => j.flags.filter((f) => f.kind === kind && f.cleared_at === null);
const eventCount = (type: string, subject: string) =>
  env.DB.prepare("SELECT count(*) AS n FROM events WHERE type = ? AND subject_id = ?").bind(type, subject).first<{ n: number }>().then((r) => r?.n ?? 0);
const listIds = async (r: Response) => ((await r.json()) as Job[]).map((j) => j.id);

beforeEach(drain);

describe("v3 question audiences and flags", () => {
  it("AC-4.1 a steven question sets the question flag; a device answer records who and clears it", async () => {
    const d = await makeDevice("work");
    const steven = await makeDevice("work");
    const b = await building(d);
    const a = await post(d, b.id, "ask", { text: "Which client version?" });
    expect(a.status).toBe(200);
    const asked = (await a.json()) as Job;
    expect(asked.state).toBe("building");
    const q = asked.questions[0];
    expect(q.audience).toBe("steven");
    const f = active(asked, "question");
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ job_id: b.id, kind: "question", set_by: `device:${d.id}`, cleared_at: null });
    expect(f[0].reason).toContain("Which client version?");
    expect(await eventCount("flag.set", f[0].id)).toBe(1);

    const ans = await deviceCall(steven, "POST", `/questions/${q.id}/answer`, { answer: "0.4.0" });
    expect(ans.status).toBe(200);
    const after = (await ans.json()) as Job;
    expect(after.questions[0]).toMatchObject({ answer: "0.4.0", answered_by: `device:${steven.id}` });
    expect(active(after, "question")).toHaveLength(0);
    expect(after.flags.find((x) => x.id === f[0].id)).toMatchObject({ cleared_by: `device:${steven.id}` });
    expect(after.flags.find((x) => x.id === f[0].id)?.cleared_at).not.toBeNull();
    expect(await eventCount("flag.cleared", f[0].id)).toBe(1);
  });

  it("AC-4.2 a person answer records the person; another lane's device cannot answer an owner question", async () => {
    const d = await makeDevice("work");
    const j = (await (await personCall("POST", "/jobs", body())).json()) as Job;
    await personCall("POST", `/jobs/${j.id}/submit`);
    await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" });
    const asked = (await (await post(d, j.id, "ask", { text: "Which repo?" })).json()) as Job;
    const q = asked.questions[0];
    expect(q.audience).toBe("owner");
    const byDevice = await deviceCall(await makeDevice("personal"), "POST", `/questions/${q.id}/answer`, { answer: "this one" });
    expect(byDevice.status).toBe(403);
    const r = await personCall("POST", `/questions/${q.id}/answer`, { answer: "this one" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).questions[0]).toMatchObject({ answer: "this one", answered_by: OWNER });
  });

  it("AC-4.3 an owner question while building is a HELPMEE; the person's answer clears it", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    const asked = (await (await post(d, b.id, "ask", { text: "Need a paid API key?", audience: "owner" })).json()) as Job;
    expect(asked.state).toBe("building");
    expect(asked.questions[0].audience).toBe("owner");
    expect(active(asked, "helpmee")).toHaveLength(1);
    expect(active(asked, "question")).toHaveLength(0);
    const r = await personCall("POST", `/questions/${asked.questions[0].id}/answer`, { answer: "No, use the free tier." });
    const after = (await r.json()) as Job;
    expect(active(after, "helpmee")).toHaveLength(0);
    expect(after.flags[0]).toMatchObject({ kind: "helpmee", cleared_by: OWNER });
    expect(after.state).toBe("building");
  });

  it("AC-4.4 a device sets stalled once; GET /jobs?flag=stalled lists the job", async () => {
    const d = await makeDevice("work");
    const watchdog = await makeDevice("work");
    const b = await building(d);
    const quiet = await building(d);
    const r = await deviceCall(watchdog, "POST", `/jobs/${b.id}/flags`, { kind: "stalled", reason: "no activity for 45 minutes" });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Job;
    const f = active(j, "stalled");
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ reason: "no activity for 45 minutes", set_by: `device:${watchdog.id}`, cleared_at: null, cleared_by: null });
    expect(Date.parse(f[0].set_at)).not.toBeNaN();
    expect(await eventCount("flag.set", f[0].id)).toBe(1);

    const again = await deviceCall(watchdog, "POST", `/jobs/${b.id}/flags`, { kind: "stalled", reason: "still quiet" });
    expect(again.status).toBe(200);
    const j2 = (await again.json()) as Job;
    expect(j2.flags).toHaveLength(1);
    expect(j2.flags[0].reason).toBe("no activity for 45 minutes");
    expect(await eventCount("flag.set", f[0].id)).toBe(1);

    const ids = await listIds(await deviceCall(d, "GET", "/jobs?flag=stalled"));
    expect(ids).toContain(b.id);
    expect(ids).not.toContain(quiet.id);
    expect(await listIds(await personCall("GET", "/jobs?flag=stalled"))).toContain(b.id);
    expect(await listIds(await personCall("GET", "/jobs?flag=stalled&state=building"))).toContain(b.id);
    expect(await listIds(await personCall("GET", "/jobs?flag=stalled&state=review"))).not.toContain(b.id);
    expect(await listIds(await personCall("GET", "/jobs?state=building"))).toEqual(expect.arrayContaining([b.id, quiet.id]));
    expect((await personCall("GET", "/jobs?flag=sleepy")).status).toBe(422);
    expect((await personCall("GET", "/jobs?state=sleepy")).status).toBe(422);
    // v1 jobs carry no flags.
    const v1 = (await (await personCall("POST", "/jobs", body({ flow: "v1" }))).json()) as Job;
    expect((await personCall("POST", `/jobs/${v1.id}/flags`, { kind: "devops", reason: "x" })).status).toBe(409);
  });

  it("AC-4.5 clearing records who and when; only a person clears helpmee", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    for (const kind of ["stalled", "devops", "helpmee", "question"])
      expect((await deviceCall(d, "POST", `/jobs/${b.id}/flags`, { kind, reason: `${kind} reason` })).status).toBe(200);
    const c = await deviceCall(d, "POST", `/jobs/${b.id}/flags/stalled/clear`);
    expect(c.status).toBe(200);
    const j = (await c.json()) as Job;
    const s = j.flags.find((f) => f.kind === "stalled")!;
    expect(s.cleared_by).toBe(`device:${d.id}`);
    expect(Date.parse(s.cleared_at!)).not.toBeNaN();
    expect(await eventCount("flag.cleared", s.id)).toBe(1);
    expect(await listIds(await personCall("GET", "/jobs?flag=stalled"))).not.toContain(b.id);
    // Clearing again changes nothing.
    expect((await deviceCall(d, "POST", `/jobs/${b.id}/flags/stalled/clear`)).status).toBe(200);
    expect(await eventCount("flag.cleared", s.id)).toBe(1);

    expect((await deviceCall(d, "POST", `/jobs/${b.id}/flags/devops/clear`)).status).toBe(200);
    expect((await deviceCall(d, "POST", `/jobs/${b.id}/flags/question/clear`)).status).toBe(200);
    const no = await deviceCall(d, "POST", `/jobs/${b.id}/flags/helpmee/clear`);
    expect(no.status).toBe(403);
    expect(await listIds(await personCall("GET", "/jobs?flag=helpmee"))).toContain(b.id);
    const yes = await personCall("POST", `/jobs/${b.id}/flags/helpmee/clear`);
    expect(yes.status).toBe(200);
    expect(((await yes.json()) as Job).flags.find((f) => f.kind === "helpmee")?.cleared_by).toBe(OWNER);
    // A flag can be set again after it was cleared.
    const re = (await (await deviceCall(d, "POST", `/jobs/${b.id}/flags`, { kind: "stalled", reason: "quiet again" })).json()) as Job;
    expect(re.flags.filter((f) => f.kind === "stalled")).toHaveLength(2);
    expect(active(re, "stalled")).toHaveLength(1);
  });

  it("stale HELPMEE (a): a device clears a helpmee that a later state change made stale", async () => {
    const d = await makeDevice("work");
    const j = (await (await personCall("POST", "/jobs", body())).json()) as Job;
    await personCall("POST", `/jobs/${j.id}/submit`);
    await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" });
    await post(d, j.id, "qualify", QUALIFY);
    await personCall("POST", `/jobs/${j.id}/approve`, {});
    expect((await deviceCall(d, "POST", `/jobs/${j.id}/flags`, { kind: "helpmee", reason: "Job approved but its lease was lost" })).status).toBe(200);
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(200);
    expect((await post(d, j.id, "report", { note: "PR open", state: "review" })).status).toBe(200);
    const r = await deviceCall(d, "POST", `/jobs/${j.id}/flags/helpmee/clear`);
    expect(r.status).toBe(200);
    const f = ((await r.json()) as Job).flags.find((x) => x.kind === "helpmee")!;
    expect(f.cleared_at).not.toBeNull();
    expect(f.cleared_by).toBe(`device:${d.id}`);
    expect(await eventCount("flag.cleared", f.id)).toBe(1);
  });

  it("stale HELPMEE (b): a helpmee set after the last state change stays; a device clear is 403", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    expect((await post(d, b.id, "report", { note: "PR open", state: "review" })).status).toBe(200);
    expect((await deviceCall(d, "POST", `/jobs/${b.id}/flags`, { kind: "helpmee", reason: "Need the owner" })).status).toBe(200);
    // A report that keeps the state is not a state change.
    expect((await post(d, b.id, "report", { note: "still waiting", state: "review" })).status).toBe(200);
    expect((await post(d, b.id, "progress", { text: "waiting for the owner" })).status).toBe(200);
    expect((await deviceCall(d, "POST", `/jobs/${b.id}/flags/helpmee/clear`)).status).toBe(403);
    const j = (await (await personCall("GET", `/jobs/${b.id}`)).json()) as Job;
    expect(active(j, "helpmee")).toHaveLength(1);
  });

  it("stale HELPMEE (c): a person clears a live helpmee as before", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    await deviceCall(d, "POST", `/jobs/${b.id}/flags`, { kind: "helpmee", reason: "Need the owner" });
    const r = await personCall("POST", `/jobs/${b.id}/flags/helpmee/clear`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).flags.find((f) => f.kind === "helpmee")?.cleared_by).toBe(OWNER);
  });

  it("AC-4.6 another lane's device gets 403; unknown kinds are 422", async () => {
    const personal = await makeDevice("personal");
    const work = await makeDevice("work");
    const b = await building(personal, "personal");
    const asked = (await (await post(personal, b.id, "ask", { text: "Q?", audience: "steven" })).json()) as Job;
    expect((await deviceCall(work, "POST", `/jobs/${b.id}/flags`, { kind: "stalled", reason: "x" })).status).toBe(403);
    expect((await deviceCall(work, "POST", `/jobs/${b.id}/flags/question/clear`)).status).toBe(403);
    expect((await deviceCall(work, "POST", `/questions/${asked.questions[0].id}/answer`, { answer: "no" })).status).toBe(403);
    expect(await listIds(await deviceCall(work, "GET", "/jobs?flag=question"))).not.toContain(b.id);
    expect((await deviceCall(personal, "POST", `/jobs/${b.id}/flags`, { kind: "bored", reason: "x" })).status).toBe(422);
    expect((await deviceCall(personal, "POST", `/jobs/${b.id}/flags`, { kind: "stalled" })).status).toBe(422);
    expect((await deviceCall(personal, "POST", `/jobs/${b.id}/flags/bored/clear`)).status).toBe(422);
    expect((await personCall("POST", "/jobs/nope/flags", { kind: "stalled", reason: "x" })).status).toBe(404);
  });
});
