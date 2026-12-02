import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

// v3.27: the `usage` flag kind (a Claude usage-limit pause) and migration 0017 that allows it.
interface Job { id: string; flags: { kind: string; reason: string; cleared_at: string | null }[] }
const active = (j: Job, kind: string) => j.flags.filter((f) => f.kind === kind && f.cleared_at === null);

describe("v3.27 usage flag", () => {
  it("AC-1.1 a device sets, lists and clears a usage flag on a building v3 job", async () => {
    const d = await makeDevice("personal");
    const n = crypto.randomUUID().slice(0, 8);
    const j = (await (await personCall("POST", "/jobs", {
      lane: "personal", repo: "owner/uf", path: `src/${n}`, title: "t", prompt: "p", idempotency_key: `uf-${n}`, flow: "v3",
    })).json()) as Job;
    await env.DB.prepare("UPDATE jobs SET state = 'building' WHERE id = ?").bind(j.id).run();

    const reason = "Claude usage limit; resumes about 2026-12-02T21:02Z";
    const r = await deviceCall(d, "POST", `/jobs/${j.id}/flags`, { kind: "usage", reason });
    expect(r.status).toBe(200);
    expect(active((await r.json()) as Job, "usage").map((f) => f.reason)).toEqual([reason]);

    const list = (await (await deviceCall(d, "GET", "/jobs?flag=usage")).json()) as Job[];
    expect(list.map((x) => x.id)).toContain(j.id);

    const c = await deviceCall(d, "POST", `/jobs/${j.id}/flags/usage/clear`);
    expect(c.status).toBe(200);
    expect(active((await c.json()) as Job, "usage")).toHaveLength(0);
  });

  it("AC-1.2 migration 0017 keeps existing flags, the one-active index and the console flag text", async () => {
    const mig = env.MIG_DB;
    const all = env.TEST_MIGRATIONS;
    expect(all.map((m) => m.name)).toContain("0017_usage_flag.sql");
    await applyD1Migrations(mig, all.filter((m) => m.name < "0017"));
    const at = "2026-12-02T20:00:00.000Z";
    await mig.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
       VALUES ('m17', 'work', 'o/r', '.', 't', 'p', 'k-m17', 'building', 0, ?, ?, 'v3')`,
    ).bind(at, at).run();
    await mig.prepare(
      `INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at, cleared_at, cleared_by, wtoken)
       VALUES ('f1', 'm17', 'helpmee', 'CI is red', 'device:x', ?, NULL, NULL, 'tok'), ('f2', 'm17', 'stalled', 'old', 'watchdog', ?, ?, 'device:x', NULL)`,
    ).bind(at, at, at).run();
    await applyD1Migrations(mig, all);

    const rows = (await mig.prepare("SELECT id, job_id, kind, reason, set_by, set_at, cleared_at, cleared_by, wtoken FROM job_flags ORDER BY id").all()).results;
    expect(rows).toEqual([
      { id: "f1", job_id: "m17", kind: "helpmee", reason: "CI is red", set_by: "device:x", set_at: at, cleared_at: null, cleared_by: null, wtoken: "tok" },
      { id: "f2", job_id: "m17", kind: "stalled", reason: "old", set_by: "watchdog", set_at: at, cleared_at: at, cleared_by: "device:x", wtoken: null },
    ]);
    const ins = (id: string, kind: string) =>
      mig.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, 'm17', ?, 'r', 'device:x', ?)").bind(id, kind, at).run();
    await ins("f3", "usage");
    await expect(ins("f4", "usage")).rejects.toThrow();
    await expect(ins("f5", "bogus")).rejects.toThrow();
    const idx = (await mig.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'job_flags'").all<{ name: string }>()).results.map((r) => r.name);
    expect(idx).toEqual(expect.arrayContaining(["job_flags_active", "job_flags_job"]));

    // The console trigger still reads the flag reason from the rebuilt table (only helpmee reaches the console).
    await mig.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'device:x', 'flag.set', 'f1', ?)")
      .bind(at, JSON.stringify({ job_id: "m17", kind: "helpmee" })).run();
    const msg = await mig.prepare("SELECT body FROM console_messages WHERE json_extract(body, '$.job_id') = 'm17' ORDER BY seq DESC").first<{ body: string }>();
    expect(JSON.parse(msg!.body).text).toBe("CI is red");
  });
});
