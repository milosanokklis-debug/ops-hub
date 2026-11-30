import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

const db = () => env.DB;
let n = 0;

async function job(lane: "personal" | "work"): Promise<string> {
  const id = `cm-job-${lane}-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  await db().prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
     VALUES (?, ?, 'owner/cm', ?, 'Console job', 'p', ?, 'building', 0, ?, ?, 'v3')`,
  ).bind(id, lane, `src/${id}`, id, at, at).run();
  return id;
}

const event = (type: string, subject: string, data: unknown = {}, actor = "device:x") =>
  db().prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, ?, ?, ?, ?)")
    .bind(new Date().toISOString(), actor, type, subject, JSON.stringify(data)).run();

const eventsFor = async (jobId: string) =>
  (await db().prepare("SELECT lane, role, kind, body FROM console_messages WHERE json_extract(body, '$.job_id') = ? ORDER BY seq").bind(jobId)
    .all<{ lane: string; role: string; kind: string; body: string }>()).results;

const consoleRow = (lane: string) =>
  db().prepare("SELECT * FROM consoles WHERE lane = ?").bind(lane).first<Record<string, unknown>>();

beforeEach(async () => {
  await db().prepare("UPDATE consoles SET first_event_at = NULL, last_event_at = NULL").run();
});

describe("migration 0009 (lane console)", () => {
  it("AC-2.1 creates consoles (one idle row per lane) and console_messages with CHECKed lane, state, role and kind", async () => {
    const tables = (await db().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results.map((r) => r.name);
    expect(tables).toContain("consoles");
    expect(tables).toContain("console_messages");
    const rows = (await db().prepare("SELECT lane, state FROM consoles ORDER BY lane").all<{ lane: string; state: string }>()).results;
    expect(rows.map((r) => r.lane)).toEqual(["personal", "work"]);
    await expect(db().prepare("INSERT INTO consoles (lane, state) VALUES ('other', 'idle')").run()).rejects.toThrow();
    await expect(db().prepare("UPDATE consoles SET state = 'sleeping' WHERE lane = 'work'").run()).rejects.toThrow();
    const at = new Date().toISOString();
    const ins = (lane: string, role: string, kind: string) =>
      db().prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES (?, ?, ?, '{}', ?)").bind(lane, role, kind, at).run();
    await ins("work", "owner", "text");
    await expect(ins("other", "owner", "text")).rejects.toThrow();
    await expect(ins("work", "robot", "text")).rejects.toThrow();
    await expect(ins("work", "owner", "poem")).rejects.toThrow();
  });

  it("AC-2.2 a job.done, question.asked or flag.set of a work job appends a work event message and marks the work console", async () => {
    const id = await job("work");
    await event("job.done", id, { state: "done", attempts: 0 });
    await event("question.asked", `q-${id}`, { job_id: id });
    await event("flag.set", `f-${id}`, { job_id: id, kind: "stalled" });
    const msgs = await eventsFor(id);
    expect(msgs.map((m) => JSON.parse(m.body).type)).toEqual(["job.done", "question.asked", "flag.set"]);
    for (const m of msgs) expect([m.lane, m.role, m.kind]).toEqual(["work", "event", "event"]);
    const body = JSON.parse(msgs[0].body);
    expect(body).toMatchObject({ job_id: id, repo: "owner/cm", title: "Console job", actor: "device:x" });
    const w = await consoleRow("work");
    expect(w?.first_event_at).toBeTruthy();
    expect(w?.last_event_at).toBeTruthy();
    const p = await consoleRow("personal");
    expect(p?.last_event_at).toBeNull();
  });

  it("AC-2.3 job.renewed, job.progress and console-actor events append nothing", async () => {
    const id = await job("personal");
    await event("job.renewed", id, { state: "building", attempts: 0 });
    await event("job.progress", id, { state: "building", attempts: 0 });
    await event("job.done", id, { state: "done", attempts: 0 }, "console:personal");
    await event("flag.set", `f-${id}`, { job_id: id, kind: "devops" }, "console:personal");
    expect(await eventsFor(id)).toEqual([]);
    expect((await consoleRow("personal"))?.last_event_at).toBeNull();
  });
});
