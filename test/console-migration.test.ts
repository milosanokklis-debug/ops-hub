import { applyD1Migrations, env } from "cloudflare:test";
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
    expect(rows).toEqual([{ lane: "hub", state: "idle" }, { lane: "personal", state: "idle" }, { lane: "work", state: "idle" }]);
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

  it("AC-2.2 real question and flag rows give the question text and flag reason; one multi-row event insert gives one message per job", async () => {
    const id = await job("work");
    const at = new Date().toISOString();
    const qid = `q-real-${id}`;
    const fid = `f-real-${id}`;
    await db().prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?, ?, ?, ?, 'steven')").bind(qid, id, "Which DB?", at).run();
    await db().prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, ?, 'helpmee', 'CI is red', 'device:x', ?)").bind(fid, id, at).run();
    await event("question.asked", qid, { job_id: id });
    await event("flag.set", fid, { job_id: id, kind: "helpmee" });
    expect((await eventsFor(id)).map((m) => JSON.parse(m.body).text)).toEqual(["Which DB?", "CI is red"]);
    const a = await job("work");
    const b = await job("work");
    await db().prepare("INSERT INTO events (at, actor, type, subject_id, data) SELECT ?, 'hub', 'job.lease_expired', id, '{}' FROM jobs WHERE id IN (?, ?)").bind(at, a, b).run();
    expect((await eventsFor(a)).length).toBe(1);
    expect((await eventsFor(b)).length).toBe(1);
  });

  it("AC-2.2 every job state-change type is injected, only into the job's lane, and last_event_at never moves back", async () => {
    const id = await job("work");
    const types = ["job.created", "job.submitted", "job.claimed", "job.qualifying", "job.qualified", "job.approved", "job.rejected",
      "job.running", "job.reported", "job.done", "job.failed", "job.cancelled", "job.lease_expired"];
    for (const t of types) await event(t, id, {});
    const msgs = await eventsFor(id);
    expect(msgs.map((m) => JSON.parse(m.body).type)).toEqual(types);
    expect(msgs.every((m) => m.lane === "work")).toBe(true);
    const late = "2999-01-01T00:00:00.000Z";
    await db().prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', 'job.done', ?, '{}')").bind(late, id).run();
    await db().prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES ('2000-01-01T00:00:00.000Z', 'hub', 'job.done', ?, '{}')").bind(id).run();
    expect((await consoleRow("work"))?.last_event_at).toBe(late);
    await db().prepare("UPDATE consoles SET last_event_at = NULL WHERE lane = 'work'").run();
  });

  it("AC-2.2 a job.done, question.asked or flag.set of a work job appends a work event message and marks the work console", async () => {
    const id = await job("work");
    await event("job.done", id, { state: "done", attempts: 0 });
    await event("question.asked", `q-${id}`, { job_id: id });
    await event("flag.set", `f-${id}`, { job_id: id, kind: "helpmee" });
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

describe("migration 0014 (console cost)", () => {
  it("a database at 0013 keeps its event messages; after 0014 each event is injected once, marked urgent or not", async () => {
    const mig = env.MIG_DB;
    const all = env.TEST_MIGRATIONS;
    expect(all.map((m) => m.name)).toContain("0014_console_cost.sql");
    await applyD1Migrations(mig, all.filter((m) => m.name < "0014"));
    const at = new Date().toISOString();
    await mig.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
       VALUES ('m14', 'work', 'o/r', '.', 't', 'p', 'k-m14', 'failed', 0, ?, ?, 'v3')`,
    ).bind(at, at).run();
    const ev = (type: string, data = "{}") => mig.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', ?, ?, ?)")
      .bind(at, type, type === "flag.set" ? "f-m14" : "m14", data).run();
    await ev("job.done");
    await applyD1Migrations(mig, all);
    await ev("job.failed");
    await ev("flag.set", JSON.stringify({ job_id: "m14", kind: "devops" }));
    const bodies = (await mig.prepare("SELECT body FROM console_messages ORDER BY seq").all<{ body: string }>()).results.map((r) => JSON.parse(r.body));
    expect(bodies.map((b) => [b.type, b.urgent])).toEqual([["job.done", undefined], ["job.failed", true]]);
    const row = await mig.prepare("SELECT events_waiting, urgent_waiting_at FROM consoles WHERE lane = 'work'").first<{ events_waiting: number; urgent_waiting_at: string }>();
    expect(row).toEqual({ events_waiting: 2, urgent_waiting_at: at });
  });
});

describe("migration 0038 (console terminals)", () => {
  it("keeps the hub console as terminal 1 with its session, messages and archives; events wake terminal 1 only", async () => {
    const mig = env.MIG_DB;
    const all = env.TEST_MIGRATIONS;
    expect(all.map((m) => m.name)).toContain("0038_console_terminals.sql");
    await applyD1Migrations(mig, all.filter((m) => m.name < "0038"));
    const at = "2026-12-01T10:00:00.000Z";
    await mig.batch([
      mig.prepare(`UPDATE consoles SET session_id = 's1', consumed_seq = 5, resets = 2, state = 'running', turn_id = 't1', turn_token_hash = 'h',
        turn_expires_at = '2999-01-01T00:00:00.000Z' WHERE lane = 'hub'`),
      mig.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('hub', 'owner', 'text', '{\"text\":\"hi\"}', ?)").bind(at),
      mig.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('hub', 'console', 'text', '{\"text\":\"yo\"}', ?)").bind(at),
      mig.prepare("INSERT INTO console_archives (id, lane, session_id, reason, from_seq, to_seq, created_at) VALUES ('a38', 'hub', 's0', 'idle', 1, 2, ?)").bind(at),
      mig.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
        VALUES ('m38', 'hub', 'o/r', '.', 't', 'p', 'k-m38', 'building', 0, ?, ?, 'v3')`).bind(at, at),
    ]);
    await applyD1Migrations(mig, all);
    const row = await mig.prepare("SELECT terminal, session_id, consumed_seq, resets, turn_id FROM consoles WHERE lane = 'hub'").all();
    expect(row.results).toEqual([{ terminal: 1, session_id: "s1", consumed_seq: 5, resets: 2, turn_id: "t1" }]);
    expect((await mig.prepare("SELECT DISTINCT terminal FROM console_messages").all()).results).toEqual([{ terminal: 1 }]);
    expect((await mig.prepare("SELECT terminal FROM console_archives WHERE id = 'a38'").first())).toEqual({ terminal: 1 });
    expect((await mig.prepare("SELECT COUNT(*) AS n FROM console_messages").first())).toEqual({ n: 2 });
    await mig.prepare("INSERT INTO consoles (lane, terminal, name, opened_at) VALUES ('hub', 2, 'Terminal 2', ?)").bind(at).run();
    await mig.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', 'job.failed', 'm38', '{}')").bind(at).run();
    const rows = (await mig.prepare("SELECT terminal, events_waiting, urgent_waiting_at FROM consoles WHERE lane = 'hub' ORDER BY terminal").all()).results;
    expect(rows).toEqual([{ terminal: 1, events_waiting: 1, urgent_waiting_at: at }, { terminal: 2, events_waiting: 0, urgent_waiting_at: null }]);
    const ev = await mig.prepare("SELECT terminal FROM console_messages WHERE role = 'event'").all();
    expect(ev.results).toEqual([{ terminal: 1 }]);
  });
});
