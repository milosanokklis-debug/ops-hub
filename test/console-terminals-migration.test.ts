import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Its own file: MIG_DB is shared by the tests of one file, and this one needs a database at 0038.
describe("migration 0039 (console terminals)", () => {
  it("keeps the hub console as terminal 1 with its session, messages and archives; events wake terminal 1 only", async () => {
    const mig = env.MIG_DB;
    const all = env.TEST_MIGRATIONS;
    expect(all.map((m) => m.name)).toContain("0039_console_terminals.sql");
    await applyD1Migrations(mig, all.filter((m) => m.name < "0039"));
    const at = "2026-12-01T10:00:00.000Z";
    await mig.batch([
      mig.prepare(`UPDATE consoles SET session_id = 's1', consumed_seq = 5, resets = 2, state = 'running', turn_id = 't1', turn_token_hash = 'h',
        turn_expires_at = '2999-01-01T00:00:00.000Z' WHERE lane = 'hub'`),
      mig.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('hub', 'owner', 'text', '{\"text\":\"hi\"}', ?)").bind(at),
      mig.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('hub', 'console', 'text', '{\"text\":\"yo\"}', ?)").bind(at),
      mig.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('hub', 'console', 'text', '{\"text\":\"yo\"}', ?)").bind(at),
      mig.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('hub', 'console', 'text', '{\"text\":\"yo\"}', ?)").bind(at),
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
    expect((await mig.prepare("SELECT COUNT(*) AS n FROM console_messages").first())).toEqual({ n: 5 });
    await mig.prepare("INSERT INTO consoles (lane, terminal, name, opened_at) VALUES ('hub', 2, 'Terminal 2', ?)").bind(at).run();
    await mig.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', 'job.failed', 'm38', '{}')").bind(at).run();
    const rows = (await mig.prepare("SELECT terminal, events_waiting, urgent_waiting_at FROM consoles WHERE lane = 'hub' ORDER BY terminal").all()).results;
    expect(rows).toEqual([{ terminal: 1, events_waiting: 1, urgent_waiting_at: at }, { terminal: 2, events_waiting: 0, urgent_waiting_at: null }]);
    const ev = await mig.prepare("SELECT terminal FROM console_messages WHERE role = 'event'").all();
    expect(ev.results).toEqual([{ terminal: 1 }]);
  });
});
