import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { expireLeases } from "../src/lease";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

const RETIRED = ["ui-forge", "ui-builder"];
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ui-layout", tier: "sonnet", mode: "light", reasoning: "Small." };
const input = (extra: object = {}) => ({ lane: "work", repo: "owner/retired", path: ".", title: "t", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3", ...extra });
const json = async (r: Response) => (await r.json()) as Record<string, unknown> & { id: string };
const read = async (id: string) => json(await personCall("GET", `/jobs/${id}`));
const set = (id: string, cols: string, ...binds: unknown[]) => env.DB.prepare(`UPDATE jobs SET ${cols} WHERE id = ?`).bind(...binds, id).run();

beforeEach(() => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run());

async function qualifying(d: TestDevice): Promise<string> {
  const { id } = await json(await personCall("POST", "/jobs", input()));
  await personCall("POST", `/jobs/${id}/submit`);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return id;
}

async function approvedOnRetired(d: TestDevice): Promise<string> {
  const id = await qualifying(d);
  expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, QUALIFY)).status).toBe(200);
  expect((await personCall("POST", `/jobs/${id}/approve`, {})).status).toBe(200);
  await set(id, "agent = 'ui-forge', requested_agent = 'ui-forge'");
  return id;
}

describe("retired agents ui-forge and ui-builder", () => {
  it("a done job that names one still reads it", async () => {
    const { id } = await json(await personCall("POST", "/jobs", input()));
    await set(id, "state = 'done', agent = 'ui-forge', requested_agent = 'ui-builder'");
    expect(await read(id)).toMatchObject({ state: "done", agent: "ui-forge", requested_agent: "ui-builder" });
  });

  it("qualify and create refuse both with 422 and store nothing", async () => {
    const d = await makeDevice("work");
    const id = await qualifying(d);
    const t = await consoleTurn(d);
    for (const agent of RETIRED) {
      const body = input({ requested_agent: agent });
      for (const r of [
        await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, agent }),
        await personCall("POST", "/jobs", body),
        await consoleCall(d, "POST", "/console/jobs", body, t),
      ]) {
        expect(r.status).toBe(422);
        expect((await json(r)).error).toBe("bad_body");
      }
    }
    expect(await read(id)).toMatchObject({ state: "qualifying", agent: null });
  });

  it("a retried job of one goes to the Qualifier, which can pick a live agent", async () => {
    const d = await makeDevice("work");
    const id = await approvedOnRetired(d);
    await set(id, "state = 'dead'");
    expect((await personCall("POST", `/jobs/${id}/retry`, {})).status).toBe(200);
    expect(await read(id)).toMatchObject({ state: "qualifying", requested_agent: null });
    expect((await json(await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" }))).id).toBe(id);
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, QUALIFY)).status).toBe(200);
  });

  it("a job the migration sent back, whose Qualifier run then died, is retried to the Qualifier", async () => {
    const d = await makeDevice("work");
    const id = await approvedOnRetired(d);
    await set(id, "state = 'dead', agent = NULL, requested_agent = NULL");
    expect((await personCall("POST", `/jobs/${id}/retry`, {})).status).toBe(200);
    expect((await read(id)).state).toBe("qualifying");
  });

  it("a retried audit job, whose agent is the auditor, stays approved", async () => {
    const d = await makeDevice("work");
    const id = await approvedOnRetired(d);
    await set(id, "state = 'dead', agent = 'agent-audit', requested_agent = NULL, auditor = 'agent-audit'");
    expect((await personCall("POST", `/jobs/${id}/retry`, {})).status).toBe(200);
    expect(await read(id)).toMatchObject({ state: "approved", agent: "agent-audit" });
  });

  const lapse = async (id: string) => {
    await set(id, "state = 'building', attempts = 0, claimed_by = 'dev-x', lease_expires_at = '2026-01-01T00:00:00.000Z'");
    await expireLeases(env.DB, Date.now());
  };

  it("a running job of one goes to the Qualifier when its lease expires", async () => {
    const id = await approvedOnRetired(await makeDevice("work"));
    await lapse(id);
    expect(await read(id)).toMatchObject({ state: "qualifying", requested_agent: null, attempts: 1 });
  });

  it("one that waits on the owner goes to the Qualifier after the answer", async () => {
    const id = await approvedOnRetired(await makeDevice("work"));
    const q = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?, ?, 'q', '2026-01-01T00:00:00.000Z', 'owner')").bind(q, id).run();
    await lapse(id);
    expect(await read(id)).toMatchObject({ state: "needs_answers", requested_agent: null, attempts: 0 });
    expect((await personCall("POST", `/questions/${q}/answer`, { answer: "yes" })).status).toBe(200);
    expect((await read(id)).state).toBe("qualifying");
  });

  it("a running job of a live agent goes back to approved and keeps its requested agent", async () => {
    const id = await approvedOnRetired(await makeDevice("work"));
    await set(id, "agent = 'ui-qa', requested_agent = 'ui-qa'");
    await lapse(id);
    expect(await read(id)).toMatchObject({ state: "approved", agent: "ui-qa", requested_agent: "ui-qa" });
  });

  it("a reopened job of one waits in review for Devops, since no Builder can take it", async () => {
    const d = await makeDevice("work");
    const id = await approvedOnRetired(d);
    const url = "https://github.com/owner/retired/pull/1";
    await set(id, "state = 'done', pr_url = ?, pr_urls = ?", url, JSON.stringify([url]));
    const r = await deviceCall(d, "POST", `/jobs/${id}/reopen`, { reason: "still open", open_prs: [url] });
    expect([r.status, (await json(r)).state]).toEqual([200, "review"]);
  });
});

describe("migration retire_ui_agents", () => {
  const db = env.MIG_DB;
  const LEASE = "2026-12-22T12:00:00.000Z";
  const ins = (id: string, state: string, agent: string | null, requested: string | null = null, holder: string | null = null) =>
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, requested_agent, claimed_by, lease_expires_at)
       VALUES (?, 'work', 'o/r', '.', 't', 'p', ?, ?, 2, '2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z', 'v3', ?, ?, ?, ?)`,
    ).bind(id, `k-${id}`, state, agent, requested, holder, holder && LEASE);

  it("sends waiting jobs back to the Qualifier and leaves running, ended and other jobs alone", async () => {
    const own = env.TEST_MIGRATIONS.find((m) => m.name.endsWith("_retire_ui_agents.sql"));
    expect(own).toBeDefined();
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < own!.name));
    await db.batch([
      ins("approved", "approved", "ui-builder", "ui-builder"),
      ins("waiting", "awaiting_approval", "ui-forge"),
      ins("draft", "draft", null, "ui-forge"),
      ins("held", "qualifying", null, "ui-builder", "dev"),
      ins("asking", "needs_answers", null, "ui-forge"),
      ins("building", "building", "ui-builder", "ui-builder", "dev"),
      ins("review", "review", "ui-forge", "ui-forge"),
      ins("done", "done", "ui-forge", "ui-forge"),
      ins("live", "approved", "ui-qa", "ui-qa"),
    ]);
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    const { results } = await db.prepare("SELECT id, state, agent, requested_agent, attempts, lease_expires_at FROM jobs ORDER BY id").all();
    const row = (id: string, state: string, agent: string | null, requested_agent: string | null, attempts = 2, lease_expires_at: string | null = null) =>
      ({ id, state, agent, requested_agent, attempts, lease_expires_at });
    expect(results).toEqual([
      row("approved", "qualifying", null, null, 0),
      row("asking", "needs_answers", null, null),
      row("building", "building", "ui-builder", "ui-builder", 2, LEASE),
      row("done", "done", "ui-forge", "ui-forge"),
      row("draft", "draft", null, null),
      row("held", "qualifying", null, null, 2, LEASE),
      row("live", "approved", "ui-qa", "ui-qa"),
      row("review", "review", "ui-forge", "ui-forge"),
      row("waiting", "qualifying", null, null, 0),
    ]);
  });
});
