import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { accessToken, call, countRows, deviceCall, makeDevice, personCall, personReq } from "./helpers";
import { resetConsoles } from "./console-helpers";

const PLANNER = { sub: "", common_name: "planner.access" };
const ownerJwt = (o: Parameters<typeof accessToken>[1] = {}, email = "owner@example.edu") => accessToken({ email }, { aud: "planner-aud", ...o });

/** A person call by a service token, with an optional forwarded owner JWT. */
async function service(method: string, path: string, body: unknown, forwarded?: string, claims: Record<string, unknown> = PLANNER): Promise<Response> {
  const req = await personReq(method, path, body, await accessToken(claims));
  if (forwarded !== undefined) req.headers.set("X-Owner-Access-Jwt", forwarded);
  return call(req);
}
const MSGS = "/consoles/concierge/messages";
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;

beforeEach(resetConsoles);

describe("concierge console (v3.92)", () => {
  it("stores a message from a verified owner: a user token, or a forwarded JWT that verifies", async () => {
    const user = await personCall("POST", MSGS, { text: "what is running?" });
    expect(user.status).toBe(201);
    const m = (await user.json()) as { seq: number };
    expect(m).toMatchObject({ lane: "concierge", terminal: 1, role: "owner", body: { text: "what is running?", owner: "owner@example.edu" } });
    const fwd = await service("POST", MSGS, { text: "and hub?", via: "concierge" }, await ownerJwt());
    expect(fwd.status).toBe(201);
    const read = (await (await personCall("GET", `${MSGS}?after=${m.seq - 1}`)).json()) as { body: { text: string } }[];
    expect(read.map((x) => x.body.text)).toEqual(["what is running?", "and hub?"]);
  });

  it("refuses everyone else with 403 not_owner and stores nothing", async () => {
    const site = env.OWNER_SITE_CLIENT_IDS;
    env.OWNER_SITE_CLIENT_IDS = "planner.access";
    try {
      const before = await countRows("console_messages", "lane = 'concierge'");
      const tries: [string, Promise<Response>][] = [
        ["service token", service("POST", MSGS, { text: "x" })],
        ["owner-site fallback (expired JWT)", service("POST", MSGS, { text: "x" }, await ownerJwt({ expSec: -60 }))],
        ["owner-site fallback (forged JWT)", service("POST", MSGS, { text: "x" }, await ownerJwt({ wrongKey: true }))],
        ["client id not allowed to forward", service("POST", MSGS, { text: "x" }, await ownerJwt(), { sub: "", common_name: "other.access" })],
        ["another person", personCall("POST", MSGS, { text: "x" }, await accessToken({ email: "someone@example.edu" }))],
      ];
      for (const [who, res] of tries) {
        const r = await res;
        expect(r.status, who).toBe(403);
        expect(await errorOf(r), who).toBe("not_owner");
      }
      expect(await countRows("console_messages", "lane = 'concierge'")).toBe(before);
      // The fallback still posts to a lane console, as before.
      expect((await service("POST", "/consoles/work/messages", { text: "x" }, "unverifiable")).status).toBe(201);
    } finally {
      env.OWNER_SITE_CLIENT_IDS = site;
    }
  });

  it("reads, stops and opens terminals like a lane's console", async () => {
    await personCall("POST", MSGS, { text: "go" });
    expect(await (await personCall("GET", "/consoles/concierge")).json()).toMatchObject({ lane: "concierge", terminal: 1, state: "queued", pending: { owner: true, events: 0 } });
    expect(await (await personCall("POST", "/consoles/concierge/stop", {})).json()).toMatchObject({ state: "idle", pending: { owner: false } });
    const t = await personCall("POST", "/consoles/concierge/terminals", {});
    expect(t.status).toBe(201);
    expect(await t.json()).toMatchObject({ lane: "concierge", terminal: 2 });
    expect((await personCall("POST", "/consoles/concierge/terminals/2/close", {})).status).toBe(200);
  });

  it("is a console key only: no job, device or lane query takes it", async () => {
    const job = { lane: "concierge", repo: "o/r", path: ".", title: "t", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3" };
    expect((await personCall("POST", "/jobs", job)).status).toBe(422);
    expect((await personCall("GET", "/jobs?lane=concierge")).status).toBe(422);
    await expect(env.DB.prepare(
      "INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at) VALUES ('cj', 'concierge', 'o/r', '.', 't', 'p', 'cj', 'ready', 'x', 'x')").run())
      .rejects.toThrow(/CHECK/);
    expect((await deviceCall(await makeDevice("hub"), "POST", MSGS, { text: "x" })).status).toBe(404);
  });
});

describe("migration 0059 (concierge console), applied after 0060 as in production", () => {
  it("keeps every console row, message, archive, index, trigger and seq counter, and adds the concierge console", async () => {
    const mig = env.MIG_DB;
    // 0078 adds columns to the rebuilt tables; in production it runs after 0059.
    const all = env.TEST_MIGRATIONS.filter((m) => !m.name.startsWith("0078"));
    await applyD1Migrations(mig, all.filter((m) => !m.name.startsWith("0059")));
    const at = "2026-12-01T10:00:00.000Z";
    await mig.batch([
      mig.prepare(`UPDATE consoles SET session_id = 's1', consumed_seq = 2, resets = 3, state = 'running', turn_id = 't1', turn_kind = 'owner', turn_token_hash = 'h', turn_expires_at = '2999-01-01T00:00:00.000Z', urgent_waiting_at = ?1 WHERE lane = 'work'`).bind(at),
      mig.prepare("INSERT INTO consoles (lane, terminal, name, opened_at, project_id) VALUES ('hub', 2, 'P', ?, 'pr1')").bind(at),
      mig.prepare("INSERT INTO console_messages (lane, terminal, role, kind, body, created_at, turn_id, client_id) VALUES ('hub', 2, 'console', 'text', '{\"text\":\"a\"}', ?, 't0', 'c0')").bind(at),
      mig.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('work', 'owner', 'text', '{\"text\":\"b\"}', ?)").bind(at),
      mig.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('work', 'owner', 'text', '{\"text\":\"gone\"}', ?)").bind(at),
      mig.prepare("INSERT INTO console_archives (id, lane, terminal, session_id, reason, note, from_seq, to_seq, created_at) VALUES ('a1', 'hub', 2, 's0', 'idle', 'n', 1, 1, ?)").bind(at),
      mig.prepare("INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow) VALUES ('m56', 'work', 'o/r', '.', 't', 'p', 'k-m56', 'building', 0, ?1, ?1, 'v3')").bind(at),
      mig.prepare("DELETE FROM console_messages WHERE seq = 3"),
    ]);
    const TABLES = ["consoles", "console_messages", "console_archives"];
    const rows = async () => Promise.all(TABLES.map(async (t) => (await mig.prepare(`SELECT * FROM ${t} WHERE lane != 'concierge' ORDER BY rowid`).all()).results));
    const norm = (sql: string) => sql.replace(/--[^\n]*/g, "").replace(/"/g, "").replace(/, 'concierge'\)/g, ")").replace(/\s+/g, " ").replace(/\s*([(),])\s*/g, "$1").trim();
    const schema = async () => Object.fromEntries((await mig.prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name != 'd1_migrations' ORDER BY name").all<{ name: string; sql: string }>())
      .results.map((r) => [r.name, norm(r.sql)]));
    const [rowsBefore, schemaBefore] = [await rows(), await schema()];
    await applyD1Migrations(mig, all);
    expect(await rows()).toEqual(rowsBefore);
    expect(await schema()).toEqual(schemaBefore);
    expect((await mig.prepare("SELECT terminal, state FROM consoles WHERE lane = 'concierge'").all()).results).toEqual([{ terminal: 1, state: "idle" }]);
    await mig.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('concierge', 'owner', 'text', '{}', ?)").bind(at).run();
    expect(await mig.prepare("SELECT MAX(seq) AS seq FROM console_messages").first()).toEqual({ seq: 4 });
    await mig.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', 'job.failed', 'm56', '{}')").bind(at).run();
    expect(await mig.prepare("SELECT events_waiting FROM consoles WHERE lane = 'work'").first()).toEqual({ events_waiting: 1 });
  });
});
