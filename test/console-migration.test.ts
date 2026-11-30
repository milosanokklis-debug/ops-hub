import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

const db = () => env.DB;
let n = 0;

async function job(lane: "personal" | "work", createdBy: string | null = `console:${lane}`): Promise<string> {
  const id = `cm-job-${lane}-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  await db().prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, created_by)
     VALUES (?, ?, 'owner/cm', ?, 'Console job', 'p', ?, 'building', 0, ?, ?, 'v3', ?)`,
  ).bind(id, lane, `src/${id}`, id, at, at, createdBy).run();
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
    expect(rows).toEqual([{ lane: "personal", state: "idle" }, { lane: "work", state: "idle" }]);
    await expect(db().prepare("INSERT INTO consoles (lane, state) VALUES ('other', 'idle')").run()).rejects.toThrow();
    await expect(db().prepare("UPDATE consoles SET state = 'sleeping' WHERE lane = 'work'").run()).rejects.toThrow();
    const at = new Date().toISOString();
    const ins = (lane: string, role: string, kind: string) =>
      db().prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES (?, ?, ?, '{}', ?)").bind(lane, role, kind, at).run();
    await ins("work", "owner", "text");
    await expect(ins("other", "owner", "text")).rejects.toThrow();
    await expect(ins("work", "robot", "text")).rejects.toThrow();
    await expect(ins("work", "owner", "poem")).rejects.toThrow();
    // body must be a JSON object, not just valid JSON.
    await expect(db().prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('work', 'owner', 'text', '[1]', ?)").bind(at).run()).rejects.toThrow();
  });

  it("AC-2.2 (0010) an owner question on a console job gives the question text; a steven question or a flag gives nothing; one multi-row insert gives one message per job", async () => {
    const id = await job("work");
    const at = new Date().toISOString();
    const ask = async (qid: string, audience: string, text: string) => {
      await db().prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?, ?, ?, ?, ?)").bind(qid, id, text, at, audience).run();
      await event("question.asked", qid, { job_id: id });
    };
    await ask(`q-own-${id}`, "owner", "Which DB?");
    await ask(`q-stv-${id}`, "steven", "Which port?");
    const fid = `f-real-${id}`;
    await db().prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, ?, 'devops', 'CI is red', 'device:x', ?)").bind(fid, id, at).run();
    await event("flag.set", fid, { job_id: id, kind: "devops" });
    expect((await eventsFor(id)).map((m) => JSON.parse(m.body).text)).toEqual(["Which DB?"]);
    const a = await job("work");
    const b = await job("work");
    await db().prepare("INSERT INTO events (at, actor, type, subject_id, data) SELECT ?, 'hub', 'job.qualified', id, '{}' FROM jobs WHERE id IN (?, ?)").bind(at, a, b).run();
    expect((await eventsFor(a)).length).toBe(1);
    expect((await eventsFor(b)).length).toBe(1);
  });

  it("AC-2.2 (0010) of a console job only job.qualified is injected, only into the job's lane, and last_event_at never moves back", async () => {
    const id = await job("work");
    const types = ["job.created", "job.submitted", "job.claimed", "job.qualifying", "job.qualified", "job.approved", "job.rejected",
      "job.running", "job.reported", "job.done", "job.failed", "job.cancelled", "job.lease_expired"];
    for (const t of types) await event(t, id, {});
    const msgs = await eventsFor(id);
    expect(msgs.map((m) => JSON.parse(m.body).type)).toEqual(["job.qualified"]);
    expect(msgs.every((m) => m.lane === "work")).toBe(true);
    const late = "2999-01-01T00:00:00.000Z";
    await db().prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', 'job.qualified', ?, '{}')").bind(late, id).run();
    await db().prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES ('2000-01-01T00:00:00.000Z', 'hub', 'job.qualified', ?, '{}')").bind(id).run();
    expect((await consoleRow("work"))?.last_event_at).toBe(late);
    await db().prepare("UPDATE consoles SET last_event_at = NULL WHERE lane = 'work'").run();
  });

  it("AC-2.2 (0010) job.qualified and an owner question of a console work job mark only the work console; jobs not made by a console append nothing", async () => {
    const id = await job("work");
    await event("job.qualified", id, { state: "awaiting_approval", attempts: 0 });
    await event("question.asked", `q-${id}`, { job_id: id });
    const msgs = await eventsFor(id);
    expect(msgs.map((m) => JSON.parse(m.body).type)).toEqual(["job.qualified", "question.asked"]);
    for (const m of msgs) expect([m.lane, m.role, m.kind]).toEqual(["work", "event", "event"]);
    expect(JSON.parse(msgs[0].body)).toMatchObject({ job_id: id, repo: "owner/cm", title: "Console job", actor: "device:x" });
    const w = await consoleRow("work");
    expect(w?.first_event_at).toBeTruthy();
    expect(w?.last_event_at).toBeTruthy();
    expect((await consoleRow("personal"))?.last_event_at).toBeNull();
    for (const by of [null, "person:owner", "device:x"]) {
      const other = await job("personal", by);
      await event("job.qualified", other, {});
      await event("question.asked", `q-${other}`, { job_id: other });
      expect(await eventsFor(other)).toEqual([]);
    }
    expect((await consoleRow("personal"))?.last_event_at).toBeNull();
  });

  it("AC-2.3 job.renewed, job.progress and console-actor events append nothing", async () => {
    const id = await job("personal");
    await event("job.renewed", id, { state: "building", attempts: 0 });
    await event("job.progress", id, { state: "building", attempts: 0 });
    await event("job.qualified", id, { state: "awaiting_approval", attempts: 0 }, "console:personal");
    await event("flag.set", `f-${id}`, { job_id: id, kind: "devops" }, "console:personal");
    expect(await eventsFor(id)).toEqual([]);
    expect((await consoleRow("personal"))?.last_event_at).toBeNull();
  });
});
