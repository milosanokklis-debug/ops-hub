/**
 * v3.42: the after-fix check (minute loop). For each finding whose fix job is done and that has a metric and a
 * baseline, the mean of the metric over the first RUNS ended agent_runs with a value, started after the merge, decides
 * improved, no_change or worse (lower is better). Worse files one revert finding.
 */
import { iso } from "../time";

const RUNS = 20;
/** improved at or below baseline * (1 - THRESHOLD), worse at or above baseline * (1 + THRESHOLD). */
const THRESHOLD = 0.1;
/** Float slack, so 3.3 against baseline 3 counts as +10%. */
const EPS = 1e-9;
/** Raw agent_runs are pruned after 30 days: a check still short of RUNS by then ends as no_change. */
const GIVE_UP_MS = 30 * 86_400_000;
const HUB = "service:hub";

/** The per-run value of each metric, as SQL on agent_runs. */
const METRIC_SQL: Record<string, string> = {
  cost_usd: "cost_usd",
  num_turns: "num_turns",
  duration_ms: "duration_ms",
  tokens: "COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)",
  failure_rate: "CASE WHEN outcome IS 'done' THEN 0.0 ELSE 1.0 END",
};

interface Candidate { id: string; auditor: string; target: string; metric: string; baseline: number; job_id: string; pr_url: string | null; merged_at: string }
interface Metric { name: string; agent?: string; repo?: string; role?: string }

function classify(value: number, baseline: number): "improved" | "no_change" | "worse" {
  if (baseline === 0) return value > 0 ? "worse" : "no_change";
  const ratio = value / baseline;
  if (ratio <= 1 - THRESHOLD + EPS) return "improved";
  if (ratio >= 1 + THRESHOLD - EPS) return "worse";
  return "no_change";
}

export async function afterFixLoop(db: D1Database, nowMs: number): Promise<void> {
  // CROSS JOIN keeps findings the outer table (https://www.sqlite.org/optoverview.html#manctrl): otherwise SQLite walks
  // every done job to look its findings up, thousands of D1 rows read every 5 minutes.
  const { results } = await db.prepare(
    `SELECT f.id, f.auditor, f.target, f.metric, f.baseline, j.id AS job_id, COALESCE(j.pr_url, (SELECT min(url) FROM job_prs WHERE job_id = j.id)) AS pr_url,
       COALESCE((SELECT max(merged_at) FROM job_prs WHERE job_id = j.id), j.updated_at) AS merged_at
     FROM findings f CROSS JOIN jobs j ON j.id = f.fix_job_id
     WHERE j.state = 'done' AND f.after_fix IS NULL AND f.metric IS NOT NULL AND f.baseline IS NOT NULL`,
  ).all<Candidate>();
  for (const f of results) await check(db, f, nowMs);
}

async function check(db: D1Database, f: Candidate, nowMs: number): Promise<void> {
  const m = JSON.parse(f.metric) as Metric;
  const r = await db.prepare(
    `SELECT count(*) AS n, avg(v) AS value FROM (
       SELECT ${METRIC_SQL[m.name]} AS v FROM agent_runs
       WHERE started_at > ?1 AND ended_at IS NOT NULL AND v IS NOT NULL AND (?2 IS NULL OR agent = ?2) AND (?3 IS NULL OR repo = ?3) AND (?4 IS NULL OR role = ?4)
       ORDER BY started_at, id LIMIT ${RUNS})`,
  ).bind(f.merged_at, m.agent ?? null, m.repo ?? null, m.role ?? null).first<{ n: number; value: number | null }>();
  const enough = r!.n >= RUNS;
  if (!enough && nowMs - Date.parse(f.merged_at) < GIVE_UP_MS) return;
  const verdict = enough ? classify(r!.value!, f.baseline) : "no_change";
  const at = iso(nowMs);
  const stmts = [
    db.prepare("UPDATE findings SET after_fix = ?, after_fix_value = ?, after_fix_note = ?, after_fix_at = ?, state = 'fixed', updated_at = ? WHERE id = ? AND after_fix IS NULL")
      .bind(verdict, r!.value, enough ? null : "insufficient_runs", at, at, f.id),
  ];
  if (verdict === "worse") {
    const summary = `Revert fix job ${f.job_id}${f.pr_url ? ` (PR ${f.pr_url})` : ""}: ${m.name} went from baseline ${f.baseline} to ${r!.value} over ${RUNS} runs`;
    const proof = [{ kind: "metric", name: m.name, before: f.baseline, after: r!.value }, ...(f.pr_url ? [{ kind: "link", url: f.pr_url }] : [])];
    stmts.push(db.prepare(
      `INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, metric, baseline, revert_of, proof, created_by, created_at, updated_at)
       SELECT ?1, ?2, ?3, 'revert', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11 WHERE NOT EXISTS (SELECT 1 FROM findings WHERE fingerprint = ?4)`,
    ).bind(crypto.randomUUID(), f.auditor, f.target, `revert:${f.id}`, summary, f.metric, f.baseline, f.id, JSON.stringify(proof), HUB, at));
  }
  await db.batch(stmts);
}
