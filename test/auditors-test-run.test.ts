import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { auditorsLoop } from "../src/loops/auditors";
import { consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { deviceCall, makeDevice, personCall } from "./helpers";

const db = env.DB;
const SCHEDULE = "SELECT enabled, cadence, next_run_at, last_run_at, current_target FROM improvement_agents WHERE key = ?";
const post = (key: string, target = "ops-builder") => personCall("POST", `/admin/auditors/${key}/test`, { target });
const refusal = async (r: Response) => ({ status: r.status, ...((await r.json()) as { error: string; detail: string }) });
const runningTest = async (key: string) =>
  ((await (await personCall("GET", "/admin/auditors")).json()) as { auditors: { key: string; running_test: boolean }[] }).auditors.find((a) => a.key === key)!.running_test;
const setAuditor = (key: string, sets: string) => db.prepare(`UPDATE improvement_agents SET ${sets} WHERE key = ?`).bind(key).run();

describe("auditor test run (v3.49)", () => {
  beforeEach(async () => {
    await db.batch([
      db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"),
      db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"),
      db.prepare("UPDATE improvement_agents SET enabled = 0, next_run_at = NULL, last_run_at = NULL, current_target = NULL, selftest_state = NULL"),
    ]);
  });

  it("opens one test-marked audit job for a disabled auditor and leaves its schedule unchanged", async () => {
    await setAuditor("agent-audit", "selftest_state = 'passed', cadence = 'daily', last_run_at = '2026-12-01T10:00:00.000Z', next_run_at = '2026-12-02T10:00:00.000Z'");
    const before = await db.prepare(SCHEDULE).bind("agent-audit").first();

    const r = await personCall("POST", "/admin/auditors/agent-audit/test", { target: "ops-builder" });

    expect(r.status).toBe(201);
    const job = (await r.json()) as Record<string, unknown>;
    expect(job).toMatchObject({
      auditor: "agent-audit", test_target: "ops-builder", title: "Audit test: agent-audit on ops-builder", state: "approved",
      lane: "hub", drive: "auto", agent: "agent-audit", tier: "opus", mode: "light", repo: "milosanokklis-debug/ops-controller",
    });
    const row = await db.prepare("SELECT idempotency_key, test_target FROM jobs WHERE id = ?").bind(job.id).first<{ idempotency_key: string; test_target: string }>();
    expect(row!.test_target).toBe("ops-builder");
    expect(row!.idempotency_key).toMatch(/^audit-test:agent-audit:[0-9a-f-]{36}$/);
    expect(await db.prepare(SCHEDULE).bind("agent-audit").first()).toEqual(before);
  });

  it("refuses with 409 while the self-test is failing, telling to rerun it", async () => {
    await setAuditor("agent-audit", "selftest_state = 'failed'");
    const r = await refusal(await post("agent-audit"));
    expect(r.status).toBe(409);
    expect(r.detail).toBe("self-test is failing: rerun the self-test (opsctl audit selftest) first");
  });

  it("refuses with 409 naming the open audit job of any auditor", async () => {
    const first = (await (await post("hub-audit")).json()) as { id: string };
    const r = await refusal(await post("agent-audit"));
    expect(r.status).toBe(409);
    expect(r.detail).toContain(first.id);
    await db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(first.id).run();
    expect((await post("agent-audit")).status).toBe(201);
  });

  it("refuses with 409 while the kill switch is on", async () => {
    await db.prepare("INSERT INTO kv (key, value) VALUES ('auditors_kill_switch', '1')").run();
    const r = await refusal(await post("agent-audit"));
    expect(r.status).toBe(409);
    expect(r.detail).toContain("kill switch");
  });

  it("answers 400 for lane-sweep and unknown keys, 422 for a bad body", async () => {
    expect((await post("lane-sweep")).status).toBe(400);
    for (const key of ["nope", "constructor", "toString", "__proto__"]) expect((await post(key)).status, key).toBe(400);
    for (const body of [{}, { target: "" }, { target: "x".repeat(301) }, { target: "a", other: 1 }])
      expect((await personCall("POST", "/admin/auditors/agent-audit/test", body)).status, JSON.stringify(body)).toBe(422);
    expect(await db.prepare("SELECT count(*) AS n FROM jobs WHERE auditor IS NOT NULL").first()).toEqual({ n: 0 });
  });

  it("refuses a device and a console event turn with 403", async () => {
    const hub = await makeDevice("hub");
    expect((await deviceCall(hub, "POST", "/admin/auditors/agent-audit/test", { target: "a" })).status).toBe(403);
    expect((await consoleCall(hub, "POST", "/admin/auditors/agent-audit/test", { target: "a" }, await consoleTurn(hub, "event"))).status).toBe(403);
  });

  it("lists running_test true only while the test job is open", async () => {
    expect(await runningTest("agent-audit")).toBe(false);
    const job = (await (await post("agent-audit")).json()) as { id: string };
    expect(await runningTest("agent-audit")).toBe(true);
    expect(await runningTest("hub-audit")).toBe(false);
    await db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").bind(job.id).run();
    expect(await runningTest("agent-audit")).toBe(false);
  });

  it("keeps the scheduler from opening a second job while the test runs, then lets the due cycle run", async () => {
    const T = Date.now();
    const due = new Date(T - 60_000).toISOString();
    await setAuditor("agent-audit", `enabled = 1, next_run_at = '${due}'`);
    const test = (await (await post("agent-audit")).json()) as { id: string };

    await auditorsLoop(db, T);
    expect(await db.prepare("SELECT count(*) AS n FROM jobs WHERE auditor = 'agent-audit'").first()).toEqual({ n: 1 });
    expect(await db.prepare("SELECT next_run_at, last_run_at FROM improvement_agents WHERE key = 'agent-audit'").first()).toEqual({ next_run_at: due, last_run_at: null });

    await db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(test.id).run();
    await auditorsLoop(db, T);
    const jobs = await db.prepare("SELECT test_target, idempotency_key FROM jobs WHERE auditor = 'agent-audit' AND state = 'approved'").all();
    expect(jobs.results).toEqual([{ test_target: null, idempotency_key: `audit:agent-audit:${due}` }]);
    expect(await db.prepare("SELECT last_run_at FROM improvement_agents WHERE key = 'agent-audit'").first()).toEqual({ last_run_at: new Date(T).toISOString() });
  });
});

describe("auditor test run from a lane console owner turn (v3.65)", () => {
  const path = "/admin/auditors/agent-improver/test";
  beforeEach(async () => {
    await resetConsoles();
    await db.batch([
      db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"),
      db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"),
      db.prepare("UPDATE improvement_agents SET selftest_state = NULL"),
    ]);
  });

  for (const lane of ["work", "personal", "hub"] as const) {
    it(`lets the ${lane} console's owner turn start a hub-lane test job as console:${lane}`, async () => {
      const d = await makeDevice(lane);
      const r = await consoleCall(d, "POST", path, { target: "agents/qualifier.md" }, await consoleTurn(d));
      expect(r.status).toBe(201);
      const job = (await r.json()) as { id: string; lane: string; auditor: string };
      expect(job).toMatchObject({ lane: "hub", auditor: "agent-improver" });
      expect(await db.prepare("SELECT created_by, test_target FROM jobs WHERE id = ?").bind(job.id).first())
        .toEqual({ created_by: `console:${lane}`, test_target: "agents/qualifier.md" });
    });
  }

  it("refuses an event turn (403), a token without a live turn (401) and a stopping turn (409), and opens nothing", async () => {
    const work = await makeDevice("work");
    const ev = await consoleCall(work, "POST", path, { target: "a" }, await consoleTurn(work, "event"));
    expect(ev.status).toBe(403);
    expect(await ev.json()).toMatchObject({ error: "forbidden" });
    await resetConsoles();
    expect((await consoleCall(work, "POST", path, { target: "a" }, "not-a-turn")).status).toBe(401);
    const turn = await consoleTurn(work);
    await db.prepare("UPDATE consoles SET state = 'stopping' WHERE lane = 'work'").run();
    expect((await consoleCall(work, "POST", path, { target: "a" }, turn)).status).toBe(409);
    expect(await db.prepare("SELECT count(*) AS n FROM jobs WHERE auditor IS NOT NULL").first()).toEqual({ n: 0 });
  });

  it("keeps the other auditor routes owner-only for a console owner turn", async () => {
    const hub = await makeDevice("hub");
    const turn = await consoleTurn(hub);
    expect((await consoleCall(hub, "PATCH", "/admin/auditors/agent-improver", { enabled: true }, turn)).status).toBe(403);
    expect((await consoleCall(hub, "PATCH", "/admin/auditors", { kill_switch: true }, turn)).status).toBe(403);
    expect((await consoleCall(hub, "POST", "/admin/auditors/agent-improver/selftest", { passed: true }, turn)).status).toBe(403);
  });
});

describe("auditor test run on a target list or all targets (v3.65)", () => {
  const path = "/admin/auditors/agent-improver/test";
  const stored = async (r: Response) => {
    expect(r.status).toBe(201);
    const job = (await r.json()) as { id: string; title: string };
    const row = await db.prepare("SELECT test_target FROM jobs WHERE id = ?").bind(job.id).first<{ test_target: string }>();
    await db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(job.id).run();
    return { test_target: row!.test_target, title: job.title };
  };
  beforeEach(async () => {
    await db.batch([
      db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"),
      db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"),
      db.prepare("UPDATE improvement_agents SET selftest_state = NULL"),
    ]);
  });

  it("test_046b069c_targets_list: opens one job with the targets joined by newlines", async () => {
    expect(await stored(await personCall("POST", path, { targets: ["a", "b"] })))
      .toEqual({ test_target: "a\nb", title: "Audit test: agent-improver on 2 targets" });
    expect(await stored(await personCall("POST", path, { targets: ["agents/x.md"] })))
      .toEqual({ test_target: "agents/x.md", title: "Audit test: agent-improver on agents/x.md" });
  });

  it("test_046b069c_all: opens one job with test_target *", async () => {
    expect(await stored(await personCall("POST", path, { all: true })))
      .toEqual({ test_target: "*", title: "Audit test: agent-improver on all targets" });
  });

  it("test_046b069c_bad_body: two keys is 400, a bad value 422, and nothing opens", async () => {
    expect((await personCall("POST", path, { target: "a", all: true })).status).toBe(400);
    expect((await personCall("POST", path, { target: "a", targets: ["a"] })).status).toBe(400);
    expect((await personCall("POST", path, { targets: ["a"], all: true })).status).toBe(400);
    for (const body of [{ all: false }, { targets: [] }, { targets: ["a\nb"] }, { targets: "a" }, { targets: [1] }, { targets: ["x".repeat(301)] },
      { targets: Array.from({ length: 31 }, (_, i) => `t${i}`) }])
      expect((await personCall("POST", path, body)).status, JSON.stringify(body)).toBe(422);
    expect(await db.prepare("SELECT count(*) AS n FROM jobs WHERE auditor IS NOT NULL").first()).toEqual({ n: 0 });
  });
});

describe("hub-improver test run (v3.65)", () => {
  beforeEach(async () => {
    await resetConsoles();
    await db.batch([
      db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"),
      db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"),
      db.prepare("UPDATE improvement_agents SET selftest_state = NULL"),
    ]);
  });

  it("test_71c23f27_hub_improver_seeded: listed disabled, and a console owner turn starts it on all targets", async () => {
    const list = (await (await personCall("GET", "/admin/auditors")).json()) as { auditors: { key: string; enabled: boolean }[] };
    expect(list.auditors.find((a) => a.key === "hub-improver")).toMatchObject({ enabled: false });
    const work = await makeDevice("work");
    const r = await consoleCall(work, "POST", "/admin/auditors/hub-improver/test", { all: true }, await consoleTurn(work));
    expect(r.status).toBe(201);
    const job = (await r.json()) as { id: string };
    expect(await db.prepare("SELECT lane, repo, related_repos, agent, auditor, test_target, created_by FROM jobs WHERE id = ?").bind(job.id).first()).toEqual({
      lane: "hub", repo: "milosanokklis-debug/ops-controller", related_repos: JSON.stringify(["milosanokklis-debug/ops-hub"]),
      agent: "hub-improver", auditor: "hub-improver", test_target: "*", created_by: "console:work",
    });
  });
});
