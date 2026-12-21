import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { afterFixLoop } from "../src/loops/afterfix";
import { countRows, makeDevice, personCall } from "./helpers";

const db = env.DB;
const MERGED = Date.parse("2026-11-01T10:00:00.000Z");
const MIN = 60_000;
const DAY = 86_400_000;
let n = 0;

/** A finding with a merged fix job: baseline 1.0 on cost_usd for `agent`. */
async function mergedFix(agent: string, metric: unknown = { name: "cost_usd", agent }, baseline: number | null = 1.0): Promise<{ id: string; job: string }> {
  const id = `f-${++n}`;
  const job = `j-${n}`;
  const pr = `https://github.com/milosanokklis-debug/ops-hub/pull/${n}`;
  const at = new Date(MERGED - DAY).toISOString();
  await db.batch([
    db.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, pr_url)
      VALUES (?, 'hub', 'milosanokklis-debug/ops-hub', '.', 't', 'p', ?, 'done', ?, ?, 'v3', ?)`).bind(job, job, at, at, pr),
    db.prepare("INSERT INTO job_prs (url, job_id, repo, lane, opened_at, merged_at, state) VALUES (?, ?, 'milosanokklis-debug/ops-hub', 'hub', ?, ?, 'merged')")
      .bind(pr, job, at, new Date(MERGED).toISOString()),
    db.prepare(`INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, metric, baseline, state, fix_job_id, created_by, created_at, updated_at)
      VALUES (?, 'agent-audit', ?, 'cost', ?, 's', ?, ?, 'fixing', ?, 'person:o', ?, ?)`)
      .bind(id, `agent:${agent}`, `fp-${id}`, metric === null ? null : JSON.stringify(metric), baseline, job, at, at),
  ]);
  return { id, job };
}

/** `count` ended runs of `agent` with cost `cost`, started after the merge (plus one before it that must not count). */
async function runs(agent: string, count: number, cost: number): Promise<void> {
  const d = await makeDevice("hub");
  const row = (key: string, at: number, c: number) =>
    db.prepare(`INSERT INTO agent_runs (device_id, lane, run_key, role, agent, started_at, ended_at, outcome, cost_usd, updated_at)
      VALUES (?, 'hub', ?, 'builder', ?, ?, ?, 'done', ?, ?)`).bind(d.id, key, agent, new Date(at).toISOString(), new Date(at + MIN).toISOString(), c, new Date(at).toISOString());
  await db.batch([row("before", MERGED - MIN, 100), ...Array.from({ length: count }, (_, i) => row(`r${i}`, MERGED + (i + 1) * MIN, cost))]);
}

const finding = (id: string) => db.prepare("SELECT state, after_fix, after_fix_value, after_fix_note FROM findings WHERE id = ?").bind(id).first();

describe("after-fix check (v3.42)", () => {
  it("classifies 20 later runs as improved, no_change or worse; only worse files one revert finding", async () => {
    const cases: [string, number, string][] = [["imp", 0.5, "improved"], ["same", 1.0, "no_change"], ["worse", 2.0, "worse"]];
    const ids: Record<string, { id: string; job: string }> = {};
    for (const [agent, cost] of cases) {
      ids[agent] = await mergedFix(agent);
      await runs(agent, 20, cost);
    }
    await afterFixLoop(db, MERGED + DAY);
    await afterFixLoop(db, MERGED + DAY + MIN);
    for (const [agent, cost, verdict] of cases) expect(await finding(ids[agent].id), agent).toEqual({ state: "fixed", after_fix: verdict, after_fix_value: cost, after_fix_note: null });
    expect(await countRows("findings", "kind = 'revert'")).toBe(1);
    const revert = await db.prepare("SELECT * FROM findings WHERE kind = 'revert'").first<Record<string, unknown>>();
    expect(revert).toMatchObject({
      auditor: "agent-audit", target: "agent:worse", fingerprint: `revert:${ids.worse.id}`, revert_of: ids.worse.id, state: "open",
      metric: JSON.stringify({ name: "cost_usd", agent: "worse" }), baseline: 1.0, created_by: "service:hub",
    });
    expect(revert!.summary).toContain(ids.worse.job);
    expect(revert!.summary).toContain("/pull/");
    expect(JSON.parse(revert!.proof as string)).toEqual([
      { kind: "metric", name: "cost_usd", before: 1.0, after: 2.0 },
      { kind: "link", url: `https://github.com/milosanokklis-debug/ops-hub/pull/${ids.worse.id.slice(2)}` },
    ]);
    const fix = await personCall("POST", `/admin/findings/${revert!.id}/fix`, {
      repo: "milosanokklis-debug/ops-controller", title: "Revert", prompt: "p", handoff: "h", agent: "ops-builder", tier: "sonnet", dry_run: true,
    });
    expect(fix.status).toBe(200);
  });

  it("leaves 19 runs unclassified, and gives no_change/insufficient_runs 31 days after the merge", async () => {
    const { id } = await mergedFix("few");
    await runs("few", 19, 2.0);
    await afterFixLoop(db, MERGED + DAY);
    expect(await finding(id)).toMatchObject({ after_fix: null });
    await afterFixLoop(db, MERGED + 31 * DAY);
    expect(await finding(id)).toEqual({ state: "fixed", after_fix: "no_change", after_fix_value: 2.0, after_fix_note: "insufficient_runs" });
    expect(await countRows("findings", "revert_of = ?", id)).toBe(0);
  });

  it("checks failure_rate and treats baseline 0 as worse when the value is above 0", async () => {
    const { id } = await mergedFix("fail", { name: "failure_rate", agent: "fail" }, 0);
    await runs("fail", 20, 1);
    await db.prepare("UPDATE agent_runs SET outcome = 'error' WHERE agent = 'fail' AND run_key IN ('r0', 'r1')").run();
    await afterFixLoop(db, MERGED + DAY);
    expect(await finding(id)).toMatchObject({ after_fix: "worse", after_fix_value: 0.1 });
  });

  it("skips a finding without metric or baseline, and a fix job not done", async () => {
    const a = await mergedFix("nom", null);
    const b = await mergedFix("nob", { name: "cost_usd", agent: "nob" }, null);
    const c = await mergedFix("open");
    await db.prepare("UPDATE jobs SET state = 'review' WHERE id = ?").bind(c.job).run();
    for (const agent of ["nom", "nob", "open"]) await runs(agent, 20, 5);
    await afterFixLoop(db, MERGED + 31 * DAY);
    for (const f of [a, b, c]) expect(await finding(f.id)).toMatchObject({ state: "fixing", after_fix: null });
  });

  it("counts only runs that carry the metric, so 20 runs without a cost leave the check open", async () => {
    const { id } = await mergedFix("nocost");
    await runs("nocost", 20, 1);
    await db.prepare("UPDATE agent_runs SET cost_usd = NULL WHERE agent = 'nocost'").run();
    await afterFixLoop(db, MERGED + DAY);
    expect(await finding(id)).toMatchObject({ after_fix: null });
  });

  it("classifies exactly +-10% as worse and improved despite float rounding", async () => {
    const up = await mergedFix("edge-up", { name: "cost_usd", agent: "edge-up" }, 3);
    const down = await mergedFix("edge-down", { name: "cost_usd", agent: "edge-down" }, 3);
    await runs("edge-up", 20, 3.3);
    await runs("edge-down", 20, 2.7);
    await afterFixLoop(db, MERGED + DAY);
    expect(await finding(up.id)).toMatchObject({ after_fix: "worse" });
    expect(await finding(down.id)).toMatchObject({ after_fix: "improved" });
  });
});
