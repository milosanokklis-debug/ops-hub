import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Entry { id: string; job_id: string; at: string; actor: string; text: string; issue_url: string | null; pr_url: string | null; step: number | null; of: number | null }
interface Job { id: string; state: string; pr_url: string | null; session_ref: string | null; branch: string | null; last_activity_at: string | null; progress: Entry[] }

let seq = 0;
function body(over: Record<string, unknown> = {}) {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/prog", path: `src/${n}`, title: "Build it", prompt: "Add the feature", idempotency_key: `pr-${n}`, flow: "v3", ...over };
}
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
const post = (d: TestDevice, id: string, op: string, b?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, b);
const activityOf = async (id: string) =>
  (await env.DB.prepare("SELECT last_activity_at AS a FROM jobs WHERE id = ?").bind(id).first<{ a: string | null }>())?.a ?? null;
/** Moves the job's last activity into the past, so the next write must set it again. */
const age = (id: string) => env.DB.prepare("UPDATE jobs SET last_activity_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(id).run();

async function drain() {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
}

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

beforeEach(drain);

describe("v3 progress log and activity", () => {
  it("AC-5.1 progress appends entries and stores session_ref, branch and pr_url", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    expect(b.progress).toEqual([]);
    const first = await post(d, b.id, "progress", { text: "Opened issue", issue_url: "https://github.com/owner/prog/issues/3", step: 1, of: 4, session_ref: "sess-abc", branch: "sup-feature" });
    expect(first.status).toBe(200);
    const j1 = (await first.json()) as Job;
    expect(j1.progress).toHaveLength(1);
    expect(j1.progress[0]).toMatchObject({ job_id: b.id, actor: `device:${d.id}`, text: "Opened issue", issue_url: "https://github.com/owner/prog/issues/3", pr_url: null, step: 1, of: 4 });
    expect(j1).toMatchObject({ session_ref: "sess-abc", branch: "sup-feature" });

    const second = await post(d, b.id, "progress", { text: "PR open", pr_url: "https://github.com/owner/prog/pull/7", step: 2, of: 4 });
    const j2 = (await second.json()) as Job;
    expect(j2.progress.map((e) => e.text)).toEqual(["Opened issue", "PR open"]);
    expect(j2).toMatchObject({ pr_url: "https://github.com/owner/prog/pull/7", session_ref: "sess-abc", branch: "sup-feature" });
    const n = await env.DB.prepare("SELECT count(*) AS n FROM events WHERE type = 'job.progress' AND subject_id = ?").bind(b.id).first<{ n: number }>();
    expect(n?.n).toBe(2);
    // The log is readable by the person (website) too.
    const all = (await (await personCall("GET", "/jobs?state=building")).json()) as Job[];
    expect(all.find((j) => j.id === b.id)?.progress).toHaveLength(2);
  });

  it("AC-5.2 progress needs the lease and the lane; bad fields are 422", async () => {
    const d = await makeDevice("work");
    const other = await makeDevice("work");
    const personal = await makeDevice("personal");
    const b = await building(d);
    expect((await post(other, b.id, "progress", { text: "not mine" })).status).toBe(409);
    expect((await post(personal, b.id, "progress", { text: "other lane" })).status).toBe(403);
    expect((await post(d, b.id, "progress", { text: "x", step: 0 })).status).toBe(422);
    expect((await post(d, b.id, "progress", { text: "x", step: 3, of: 2 })).status).toBe(422);
    expect((await post(d, b.id, "progress", { text: "x", step: 1.5 })).status).toBe(422);
    expect((await post(d, b.id, "progress", { text: "" })).status).toBe(422);
    expect((await post(d, b.id, "progress", { text: "x", extra: true })).status).toBe(422);
    await env.DB.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), b.id).run();
    expect((await post(d, b.id, "progress", { text: "late" })).status).toBe(409);
    const left = await env.DB.prepare("SELECT count(*) AS n FROM job_progress WHERE job_id = ?").bind(b.id).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("AC-5.3 device writes set last_activity_at; a device flag does not", async () => {
    const d = await makeDevice("work");
    const watchdog = await makeDevice("work");
    const before = Date.now();
    const b = await building(d);
    expect(Date.parse((await activityOf(b.id))!)).toBeGreaterThanOrEqual(before - 1000);
    for (const [op, payload] of [["renew", undefined], ["report", { note: "halfway" }], ["progress", { text: "step" }]] as const) {
      await age(b.id);
      const t = Date.now();
      expect((await post(d, b.id, op, payload)).status).toBe(200);
      expect(Date.parse((await activityOf(b.id))!), op).toBeGreaterThanOrEqual(t - 1000);
    }
    await age(b.id);
    expect((await deviceCall(watchdog, "POST", `/jobs/${b.id}/flags`, { kind: "stalled", reason: "quiet" })).status).toBe(200);
    expect(await activityOf(b.id)).toBe("2026-01-01T00:00:00.000Z");
    // A person's write is not device activity.
    const j = (await (await personCall("POST", "/jobs", body())).json()) as Job;
    expect(j.last_activity_at).toBeNull();
    await personCall("POST", `/jobs/${j.id}/submit`);
    expect(await activityOf(j.id)).toBeNull();
  });

  it("AC-5.4 the claiming device appends progress to a done job; others and failed or dead jobs are refused", async () => {
    const d = await makeDevice("work");
    const other = await makeDevice("work");
    const b = await building(d);
    expect((await post(d, b.id, "complete", { result: "done" })).status).toBe(200);
    const res = await post(d, b.id, "progress", { text: "update after merge: ok" });
    expect(res.status).toBe(200);
    const j = (await res.json()) as Job;
    expect(j.state).toBe("done");
    expect(j.progress.map((e) => e.text)).toContain("update after merge: ok");
    expect((await post(other, b.id, "progress", { text: "not mine" })).status).toBe(409);
    // The webhook marks a job done without clearing claimed_by, so the holder can still post.
    const w = await building(d);
    await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL WHERE id = ?").bind(w.id).run();
    expect((await post(d, w.id, "progress", { text: "after webhook" })).status).toBe(200);
    for (const state of ["failed", "dead"]) {
      const f = await building(d);
      await env.DB.prepare("UPDATE jobs SET state = ?, lease_expires_at = NULL WHERE id = ?").bind(state, f.id).run();
      expect((await post(d, f.id, "progress", { text: "late" })).status).toBe(409);
    }
  });
});

describe("786b1840 a note on a flagged job no device holds", () => {
  const flag = async (id: string, kind: string) =>
    expect((await personCall("POST", `/jobs/${id}/flags`, { kind, reason: "quiet" })).status).toBe(200);
  const expire = (id: string) => env.DB.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), id).run();
  const jobRow = (id: string) =>
    env.DB.prepare("SELECT state, claimed_by, lease_expires_at, last_activity_at, updated_at, branch, session_ref, pr_url FROM jobs WHERE id = ?").bind(id).first();
  const count = async (sql: string, id: string) => (await env.DB.prepare(sql).bind(id).first<{ n: number }>())!.n;
  const entries = (id: string) => count("SELECT count(*) AS n FROM job_progress WHERE job_id = ?", id);
  const events = (id: string) => count("SELECT count(*) AS n FROM events WHERE type = 'job.progress' AND subject_id = ?", id);

  async function unclaimed(d: TestDevice): Promise<string> {
    const b = await building(d);
    await env.DB.prepare("UPDATE jobs SET state = 'approved', claimed_by = NULL, lease_expires_at = NULL WHERE id = ?").bind(b.id).run();
    return b.id;
  }

  async function accepts(id: string, devops: TestDevice) {
    const before = await jobRow(id);
    const [n, ev] = [await entries(id), await events(id)];
    const res = await post(devops, id, "progress", { text: "devops: cleared", issue_url: "https://github.com/owner/prog/issues/9" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Job).progress.at(-1)).toMatchObject({ actor: `device:${devops.id}`, text: "devops: cleared", issue_url: "https://github.com/owner/prog/issues/9" });
    expect(await jobRow(id)).toEqual(before);
    expect([await entries(id), await events(id)]).toEqual([n + 1, ev + 1]);
  }

  async function refuses(id: string, d: TestDevice, b: Record<string, unknown> = { text: "no" }) {
    const n = await entries(id);
    const res = await post(d, id, "progress", b);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "lease_lost" });
    expect(await entries(id)).toBe(n);
  }

  it.each(["stalled", "devops"])("786b1840 an approved job nobody claimed with a %s flag takes a lane device's note", async (kind) => {
    const d = await makeDevice("work");
    const id = await unclaimed(d);
    await flag(id, kind);
    await accepts(id, await makeDevice("work"));
  });

  it("786b1840 a building job with an expired lease and a review job take the note", async () => {
    const d = await makeDevice("work");
    const devops = await makeDevice("work");
    const b = await building(d);
    await flag(b.id, "stalled");
    await expire(b.id);
    await accepts(b.id, devops);
    const r = await building(d);
    expect((await post(d, r.id, "report", { note: "PR open", state: "review" })).status).toBe(200);
    await flag(r.id, "devops");
    await accepts(r.id, devops);
  });

  it("786b1840 without an active stalled or devops flag, or under a live lease, a non-holder is refused", async () => {
    const d = await makeDevice("work");
    const devops = await makeDevice("work");
    const id = await unclaimed(d);
    await refuses(id, devops);
    await flag(id, "stalled");
    expect((await personCall("POST", `/jobs/${id}/flags/stalled/clear`, {})).status).toBe(200);
    await refuses(id, devops);
    await flag(id, "question");
    await flag(id, "helpmee");
    await refuses(id, devops);
    const live = await building(d);
    await flag(live.id, "stalled");
    await refuses(live.id, devops);
  });

  it("786b1840 the note carries only text and issue_url, and another lane is refused", async () => {
    const d = await makeDevice("work");
    const devops = await makeDevice("work");
    const id = await unclaimed(d);
    await flag(id, "devops");
    for (const extra of [{ pr_url: "https://github.com/owner/prog/pull/1" }, { pr_urls: [] }, { branch: "b" }, { session_ref: "s" }, { step: 1 }, { of: 2 }]) {
      await refuses(id, devops, { text: "no", ...extra });
    }
    expect((await post(await makeDevice("personal"), id, "progress", { text: "no" })).status).toBe(403);
  });
});
