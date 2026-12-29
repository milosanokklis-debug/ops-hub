import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

// Migration 0083 runs on the second database (MIG_DB): everything before it, projects and jobs of every kind, then 0083.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const NAME = "0083_projects_auto.sql";
const AT = "2026-12-01T10:00:00.000Z";
type Row = Record<string, unknown>;

const OPEN = ["draft", "qualifying", "needs_answers", "awaiting_approval", "approved", "building", "review"];
const CLOSED = ["done", "failed", "dead"];
/** [id, state, drive, kind], the rows of the handoff's table. */
const PROJECTS: [id: string, state: string, drive: string, kind: string][] = [
  ["planning", "planning", "plan", "coding"],
  ["active-plan", "active", "plan", "coding"],
  ["active-auto", "active", "auto", "coding"],
  ["paused", "paused", "plan", "coding"],
  ["done", "done", "plan", "coding"],
  ["archived", "archived", "plan", "coding"],
  ["workspace", "active", "plan", "workspace"],
  ["workspace-paused", "paused", "plan", "workspace"],
];
const LIVE = ["planning", "active-plan", "active-auto", "paused", "workspace", "workspace-paused"];
const TALK = ["ui-tokens", "ui-components", "ui-layout", "ui-state", "ui-qa"];

const project = (id: string, state: string, drive: string, kind: string) =>
  db.prepare(
    `INSERT INTO projects (id, lane, title, proposal, repos, idempotency_key, created_by, created_at, updated_at, state, drive, kind)
     VALUES (?1, 'work', 't', 'p', '["o/r"]', ?1, 'person:o', ?2, ?2, ?3, ?4, ?5)`,
  ).bind(id, AT, state, drive, kind);
const job = (id: string, projectId: string | null, role: string | null, state: string, x: { drive?: string; agent?: string; note?: string; read?: number; claimed?: string } = {}) =>
  db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, project_id, project_role, drive, requested_agent, decision_note, chat_read_seq, claimed_by, lease_expires_at)
     VALUES (?1, 'work', 'o/r', '.', 't', 'p', ?1, ?2, ?3, ?3, 'v3', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
  ).bind(id, state, AT, projectId, role, x.drive ?? "plan", x.agent ?? null, x.note ?? null, x.read ?? 0, x.claimed ?? null, x.claimed ? AT : null);
const message = (seq: number, jobId: string, role: string, text: string) =>
  db.prepare("INSERT INTO job_messages (seq, job_id, role, kind, body, created_at) VALUES (?, ?, ?, 'text', ?, ?)").bind(seq, jobId, role, JSON.stringify({ text }), AT);

const rows = async (table: string) => new Map((await db.prepare(`SELECT * FROM ${table} ORDER BY id`).all<Row>()).results.map((r) => [r.id as string, r]));
/** What changed per row: the id and only its changed columns. */
const diff = (a: Map<string, Row>, b: Map<string, Row>) =>
  Object.fromEntries([...b].flatMap(([id, r]) => {
    const changed = Object.entries(r).filter(([k, v]) => v !== a.get(id)![k]);
    return changed.length ? [[id, Object.fromEntries(changed)]] : [];
  }));

let projects: Row;
let jobs: Row;
let after: { projects: Map<string, Row>; jobs: Map<string, Row> };

beforeAll(async () => {
  await applyD1Migrations(db, all.filter((m) => m.name < "0083"));
  await db.batch(PROJECTS.map((p) => project(...p)));
  await db.batch(PROJECTS.flatMap(([p]) => [...OPEN, ...CLOSED].flatMap((s) => ["section", "change", "plan"].map((r) => job(`${p}/${r}/${s}`, p, r, s)))));
  await db.batch([
    ...TALK.map((agent) => job(`talk/${agent}`, "active-plan", "change", "qualifying", { agent })),
    job("asked-builder", "active-plan", "change", "qualifying", { agent: "ops-builder" }),
    job("audit-proposal", "active-plan", "change", "awaiting_approval"),
    job("board-job", null, null, "qualifying"),
    job("already-auto", "active-auto", "change", "qualifying", { drive: "auto", claimed: "device:d" }),
    job("chat-unread", "active-plan", "section", "qualifying", { note: "Old note", read: 2, claimed: "device:d" }),
    job("chat-no-note", "active-plan", "section", "draft"),
    job("chat-read", "active-plan", "section", "qualifying", { note: "Keep", read: 6, claimed: "device:d" }),
    job("chat-talk", "active-plan", "change", "qualifying", { agent: "ui-qa", claimed: "device:d" }),
    message(1, "chat-unread", "owner", "read before"),
    message(2, "chat-unread", "qualifier", "an answer"),
    message(3, "chat-unread", "owner", "Use the \"blue\" one"),
    message(4, "chat-unread", "qualifier", "not the owner's"),
    message(5, "chat-unread", "owner", "and ship it\ntoday"),
    message(6, "chat-read", "owner", "read"),
    message(7, "chat-talk", "owner", "still a chat"),
    message(8, "chat-no-note", "owner", "Only this"),
    db.prepare(
      `INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, state, fix_job_id, created_by, created_at, updated_at)
       VALUES ('f1', 'agent-audit', 't', 'code', 'fp', 's', 'fixing', 'audit-proposal', 'device:d', ?1, ?1)`,
    ).bind(AT),
  ]);
  const before = { projects: await rows("projects"), jobs: await rows("jobs") };
  await applyD1Migrations(db, all);
  after = { projects: await rows("projects"), jobs: await rows("jobs") };
  projects = diff(before.projects, after.projects);
  jobs = diff(before.jobs, after.jobs);
});

describe("migration 0083 (projects always run in AUTO)", () => {
  it("every active or paused project is AUTO; planning, done and archived ones keep every column", () => {
    expect(projects).toEqual(Object.fromEntries(["active-plan", "paused", "workspace", "workspace-paused"].map((id) => [id, { drive: "auto" }])));
  });

  it("exactly the open section and change jobs of a project that is not over become AUTO; plan, talk, audit, board and closed jobs keep every column", () => {
    const flipped = LIVE.flatMap((p) => ["section", "change"].flatMap((r) => OPEN.map((s) => `${p}/${r}/${s}`)));
    const chats = ["chat-unread", "chat-no-note", "chat-read"];
    expect(Object.keys(jobs).sort()).toEqual([...flipped, ...chats, "asked-builder"].sort());
    for (const id of [...flipped, "asked-builder", "chat-read"]) expect(jobs[id], id).toEqual({ drive: "auto" });
  });

  it("the owner's unread chat messages move to the note, in order, and a fresh Qualifier takes the job", () => {
    expect(jobs["chat-unread"]).toEqual({
      drive: "auto", decision_note: "Old note\n\nUse the \"blue\" one\n\nand ship it\ntoday", chat_read_seq: 5, claimed_by: null, lease_expires_at: null,
    });
    expect(jobs["chat-no-note"]).toEqual({ drive: "auto", decision_note: "Only this", chat_read_seq: 8 });
  });

  it("a second run changes nothing", async () => {
    for (const q of all.find((m) => m.name === NAME)!.queries) await db.prepare(q).run();
    expect(diff(after.projects, await rows("projects"))).toEqual({});
    expect(diff(after.jobs, await rows("jobs"))).toEqual({});
  });
});
