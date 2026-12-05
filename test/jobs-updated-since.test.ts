import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { personCall } from "./helpers";

// v3.45: GET /jobs?updated_since=<iso> lists only the jobs that changed at or after that time: the job row
// (updated_at) or a question, flag or progress row of it.
const OLD = "2026-01-01T00:00:00.000Z";
const SINCE = "2026-06-01T00:00:00.000Z";
const NEW = "2026-06-02T00:00:00.000Z";
const ids = ["us-same", "us-row", "us-question", "us-answer", "us-flag-set", "us-flag-cleared", "us-progress", "us-done"];

const ids_of = async (path: string) => ((await (await personCall("GET", path)).json()) as { id: string }[]).map((j) => j.id).filter((id) => id.startsWith("us-")).sort();

beforeAll(async () => {
  const db = env.DB;
  await db.batch([
    ...ids.map((id) =>
      db.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow)
        VALUES (?1, 'work', 'o/us', '.', ?1, 'p', ?1, ?2, ?3, ?4, 'v3')`)
        .bind(id, id === "us-done" ? "done" : "building", OLD, id === "us-row" || id === "us-done" ? NEW : OLD)),
    db.prepare("INSERT INTO questions (id, job_id, text, asked_at) VALUES ('q1', 'us-question', 'why?', ?)").bind(NEW),
    db.prepare("INSERT INTO questions (id, job_id, text, asked_at, answer, answered_at) VALUES ('q2', 'us-answer', 'why?', ?, 'because', ?)").bind(OLD, NEW),
    db.prepare("INSERT INTO questions (id, job_id, text, asked_at) VALUES ('q3', 'us-same', 'old', ?)").bind(OLD),
    db.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES ('f1', 'us-flag-set', 'devops', 'r', 'x', ?)").bind(NEW),
    db.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at, cleared_at, cleared_by) VALUES ('f2', 'us-flag-cleared', 'devops', 'r', 'x', ?, ?, 'x')").bind(OLD, NEW),
    db.prepare("INSERT INTO job_progress (id, job_id, at, actor, text) VALUES ('p1', 'us-progress', ?, 'builder', 'step')").bind(NEW),
  ]);
});

describe("GET /jobs?updated_since", () => {
  it("lists only the jobs whose row, questions, flags or progress changed at or after the time", async () => {
    expect(await ids_of(`/jobs?updated_since=${SINCE}`)).toEqual(ids.filter((id) => id !== "us-same").sort());
    expect(await ids_of(`/jobs?updated_since=${NEW}`)).toEqual(ids.filter((id) => id !== "us-same").sort());
    expect(await ids_of("/jobs?updated_since=2026-06-03T00:00:00Z")).toEqual([]);
  });

  it("works with the other filters: open=1 leaves the done job out, fields=summary keeps its shape", async () => {
    expect(await ids_of(`/jobs?open=1&updated_since=${SINCE}`)).not.toContain("us-done");
    const s = (await (await personCall("GET", `/jobs?fields=summary&updated_since=${SINCE}`)).json()) as Record<string, unknown>[];
    expect(Object.keys(s.find((j) => j.id === "us-row")!).sort()).toEqual(
      Object.keys(((await (await personCall("GET", "/jobs?fields=summary")).json()) as Record<string, unknown>[]).find((j) => j.id === "us-row")!).sort(),
    );
  });

  it("without updated_since the list is unchanged; a far-past time gives the same jobs", async () => {
    expect(await ids_of("/jobs?updated_since=2000-01-01T00:00:00Z")).toEqual(await ids_of("/jobs"));
  });

  it("rejects a time that is not ISO 8601 with a zone", async () => {
    for (const bad of ["yesterday", "2026-06-01", "2026-06-01T00:00:00", ""])
      expect((await personCall("GET", `/jobs?updated_since=${encodeURIComponent(bad)}`)).status, bad).toBe(422);
  });
});
