/** Contract v3.18: agent runs of a lane (counts, roles, ids and times only; never a prompt or result text). */
import { iso } from "../time";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { keepAndDeleteRuns, pastRollup, rollupLateRun, RUN_KEEP_MS, RUN_POST_MS } from "../usage";
import { badBody, int, isoTime, oneOf, onlyKeys, str } from "../validate";
import { FINISHED } from "./auditors";
import { readLane } from "./lane-query";
import { wrongLane } from "./tasks";

/** v3.41: qa, planner, scribe, auditor and qol join the roles; v3.97: taskmaster. */
export const RUN_ROLES = ["qualifier", "builder", "steven", "devops", "console", "qa", "planner", "scribe", "auditor", "qol", "taskmaster"] as const;
/** The agent a role runs when a post names none; migration 0032 backfills old rows with the same table. */
export const DEFAULT_AGENT: Record<(typeof RUN_ROLES)[number], string> = {
  qualifier: "qualifier", builder: "ops-builder", steven: "bigbosssteven", devops: "devops", console: "lane-console",
  qa: "qa-kevin", planner: "project-planner", scribe: "project-scribe", auditor: "agent-audit", qol: "qol", taskmaster: "taskmaster",
};
const OUTCOMES = ["done", "error", "killed", "unknown"] as const;
const COUNTS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "num_turns", "duration_ms"] as const;
const RUN_KEYS = ["run_key", "role", "agent", "job_id", "started_at", "ended_at", "outcome", "model", ...COUNTS, "cost_usd"];
/** An open run counts as running while its row or its device's last heartbeat is newer than this. */
export const RUN_STALE_MS = 10 * 60_000;

function count(v: unknown, name: string): number | null {
  if (v === undefined || v === null) return null;
  // Token sums can pass 2^31, so any safe integer >= 0.
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw badBody(`${name} must be an integer >= 0`);
  return v;
}

function checkAgent(agent: string | null): void {
  if (agent !== null && !/^[a-z0-9][a-z0-9._:-]{0,63}$/.test(agent)) throw badBody("agent may hold only a-z, 0-9 and . _ : - (starting with a letter or digit)");
}

const optTime = (v: unknown, name: string) => (v === undefined || v === null ? null : isoTime(v, name));

async function postRun(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, RUN_KEYS);
  const key = str(b.run_key, "run_key", { max: 100 }) as string;
  if (!/^[A-Za-z0-9._:-]+$/.test(key)) throw badBody("run_key may hold only letters, digits and . _ : -");
  const role = oneOf(b.role, "role", RUN_ROLES);
  const agent = (str(b.agent, "agent", { optional: true, nullable: true, max: 64 }) ?? null) as string | null;
  checkAgent(agent);
  const jobId = (str(b.job_id, "job_id", { optional: true, nullable: true, max: 100 }) ?? null) as string | null;
  const started = isoTime(b.started_at, "started_at");
  const ended = optTime(b.ended_at, "ended_at");
  const outcome = b.outcome === undefined || b.outcome === null ? null : oneOf(b.outcome, "outcome", OUTCOMES);
  const model = (str(b.model, "model", { optional: true, nullable: true, max: 64 }) ?? null) as string | null;
  if (model !== null && !/^[\x21-\x7e]+$/.test(model)) throw badBody("model must be printable ASCII with no spaces");
  const counts = COUNTS.map((k) => count(b[k], k));
  let cost: number | null = null;
  if (b.cost_usd !== undefined && b.cost_usd !== null) {
    if (typeof b.cost_usd !== "number" || !Number.isFinite(b.cost_usd) || b.cost_usd < 0 || b.cost_usd > 1e6) throw badBody("cost_usd must be a number >= 0");
    cost = b.cost_usd;
  }
  const db = c.env.DB;
  let repo: string | null = null;
  if (jobId !== null) {
    const job = await db.prepare("SELECT lane, repo FROM jobs WHERE id = ?").bind(jobId).first<{ lane: string; repo: string }>();
    if (!job) throw notFound("no such job");
    if (job.lane !== c.caller.lane) throw wrongLane();
    repo = job.repo || null;
  }
  const own = { deviceId: c.caller.deviceId!, runKey: key };
  const numbers = { agent, role, job_id: jobId, repo, model, outcome, ...Object.fromEntries(COUNTS.map((k, i) => [k, counts[i]])), cost_usd: cost };
  const late = pastRollup(started, c.now) && addsTo((await listRuns(c, own))[0], started, numbers);
  // One row per device and run_key: a later post fills in what it carries and never clears what is there,
  // so a late start post cannot reopen an ended run. v3.120: a run past RUN_POST_MS is only updated, never added:
  // it may be in its job's kept usage already.
  const upsert = db.prepare(
    `INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, repo, started_at, ended_at, outcome, model,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, num_turns, duration_ms, cost_usd, updated_at, agent)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, COALESCE(?19, ?20)
     WHERE ?7 >= ?21 OR EXISTS (SELECT 1 FROM agent_runs WHERE device_id = ?1 AND run_key = ?3)
     ON CONFLICT (device_id, run_key) DO UPDATE SET
       role = excluded.role, agent = COALESCE(?19, agent, ?20), job_id = COALESCE(excluded.job_id, job_id), repo = COALESCE(excluded.repo, repo),
       started_at = min(started_at, excluded.started_at), ended_at = COALESCE(excluded.ended_at, ended_at),
       outcome = COALESCE(excluded.outcome, outcome), model = COALESCE(excluded.model, model),
       input_tokens = COALESCE(excluded.input_tokens, input_tokens), output_tokens = COALESCE(excluded.output_tokens, output_tokens),
       cache_read_tokens = COALESCE(excluded.cache_read_tokens, cache_read_tokens), cache_write_tokens = COALESCE(excluded.cache_write_tokens, cache_write_tokens),
       num_turns = COALESCE(excluded.num_turns, num_turns), duration_ms = COALESCE(excluded.duration_ms, duration_ms),
       cost_usd = COALESCE(excluded.cost_usd, cost_usd), updated_at = excluded.updated_at`,
  ).bind(c.caller.deviceId, c.caller.lane, key, role, jobId, repo, started, ended, outcome, model, ...counts, cost, iso(c.now), agent, DEFAULT_AGENT[role], iso(c.now - RUN_POST_MS));
  const [{ meta }] = await db.batch([upsert, ...(late ? rollupLateRun(db, started, c.now) : [])]);
  if (meta.changes === 0) throw new HttpError(410, "run_too_old", "the run started about 30 days ago or more and is not stored: its numbers cannot be added any more");
  const [row] = await listRuns(c, own);
  return json(row);
}

interface RunRow { ended_at: string | null; outcome: string | null; running: number }

/** True when a post changes what usage_daily counts of the stored run; false for a repeated post. */
const addsTo = (stored: Record<string, unknown> | undefined, started: string, numbers: Record<string, unknown>): boolean =>
  !stored || started < (stored.started_at as string) || Object.entries(numbers).some(([k, v]) => v !== null && v !== stored[k]);

async function listRuns(c: Ctx, o: { lane?: string | null; since?: string | null; running?: boolean; limit?: number; deviceId?: string; runKey?: string; agent?: string | null }) {
  const stale = iso(c.now - RUN_STALE_MS);
  // A literal lane and ended_at predicate let SQLite use agent_runs_lane_ended; a bound-parameter OR never does. For
  // running=1 the `+` keeps SQLite from walking agent_runs_lane_started for the sort past every ended run.
  const lane = o.lane ? "r.lane = ?2" : "?2 IS NULL";
  const open = o.running ? " AND r.ended_at IS NULL" : "";
  const order = o.running ? "+started_at" : "started_at";
  // A `?4 IS NULL OR` term cannot use UNIQUE(device_id, run_key), so the one-run read-back drops it: https://www.sqlite.org/optoverview.html
  const one = o.deviceId && o.runKey ? "r.device_id = ?4 AND r.run_key = ?5" : "(?4 IS NULL OR r.device_id = ?4) AND (?5 IS NULL OR r.run_key = ?5)";
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM (
       SELECT r.id, r.device_id, d.name AS device_name, r.lane, r.run_key, r.role, r.agent, r.job_id, j.title AS job_title, r.repo,
         r.started_at, r.ended_at, r.outcome, r.model, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens,
         r.cost_usd, r.num_turns, r.duration_ms, r.updated_at,
         (r.ended_at IS NULL AND COALESCE(j.state NOT IN ${FINISHED}, 1) AND max(r.updated_at, COALESCE(d.last_seen_at, '')) > ?1) AS running
       FROM agent_runs r JOIN devices d ON d.id = r.device_id LEFT JOIN jobs j ON j.id = r.job_id
       WHERE ${lane}${open} AND (?3 IS NULL OR r.started_at >= ?3) AND ${one}${o.agent ? " AND r.agent = ?8" : ""}
     ) WHERE ?6 = 0 OR running = 1
     ORDER BY ${order} DESC, id DESC LIMIT ?7`,
  ).bind(stale, o.lane ?? null, o.since ?? null, o.deviceId ?? null, o.runKey ?? null, o.running ? 1 : 0, o.limit ?? 50, ...(o.agent ? [o.agent] : [])).all<RunRow>();
  // An open row whose device went quiet or whose job finished is not running any more: it shows as unknown.
  return results.map((r) => ({ ...r, running: r.running === 1, outcome: r.ended_at === null && r.running !== 1 ? "unknown" : r.outcome }));
}

async function getRuns(c: Ctx): Promise<Response> {
  const q = c.url.searchParams;
  const since = q.get("since");
  const running = q.get("running");
  if (running !== null && running !== "0" && running !== "1") throw badBody("running must be 0 or 1");
  const limit = q.get("limit") === null ? 50 : int(Number(q.get("limit")), "limit", 1);
  if (limit > 500) throw badBody("limit must be at most 500");
  const agent = q.get("agent");
  checkAgent(agent);
  return json(await listRuns(c, { lane: readLane(c), agent, since: since === null ? null : isoTime(since.replace(" ", "+"), "since"), running: running === "1", limit }));
}

const SUM_COLS = ["runs", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost_usd", "num_turns"] as const;
type Sums = Record<(typeof SUM_COLS)[number], number>;
interface RunGroup extends Sums { role: string; job_id: string | null; repo: string | null; title: string | null; project_role: string | null }

function sumOf(groups: RunGroup[]): Sums {
  return Object.fromEntries(SUM_COLS.map((k) => [k, groups.reduce((n, g) => n + g[k], 0)])) as Sums;
}

const tokensOf = (s: Sums) => s.input_tokens + s.output_tokens + s.cache_read_tokens + s.cache_write_tokens;

/** The groups' sums per value of `key`, costliest first, then most tokens; runs without that value are left out. */
function sumBy(groups: RunGroup[], key: "role" | "job_id" | "repo"): { first: RunGroup; sums: Sums }[] {
  const by = new Map<string, RunGroup[]>();
  for (const g of groups) {
    const value = g[key];
    if (value === null) continue;
    const same = by.get(value);
    if (same) same.push(g);
    else by.set(value, [g]);
  }
  return [...by.values()].map((g) => ({ first: g.find((x) => x.repo !== null) ?? g[0]!, sums: sumOf(g) }))
    .sort((a, b) => b.sums.cost_usd - a.sums.cost_usd || tokensOf(b.sums) - tokensOf(a.sums));
}

async function summary(c: Ctx): Promise<Response> {
  const q = c.url.searchParams;
  // v3.31: `since` (instead of days, at most 30 days back: runs are kept that long) sets the window's start.
  const given = q.get("since");
  if (given !== null && q.has("days")) throw badBody("give days or since, not both");
  const days = given === null ? Number(oneOf(q.get("days") ?? "1", "days", ["1", "7"] as const)) : null;
  const since = given === null ? iso(c.now - days! * 24 * 3_600_000) : isoTime(given.replace(" ", "+"), "since");
  if (Date.parse(since) < c.now - RUN_KEEP_MS) throw badBody("since must be within the last 30 days");
  const lane = readLane(c);
  const { results: groups } = await c.env.DB.prepare(
    `SELECT g.*, j.title, j.project_role FROM (
       SELECT r.role, r.job_id, r.repo, count(*) AS runs, ${SUM_COLS.slice(1).map((k) => `COALESCE(sum(r.${k}), 0) AS ${k}`).join(", ")}
       FROM agent_runs r WHERE ${lane ? "r.lane = ?1" : "?1 IS NULL"} AND r.ended_at >= ?2 GROUP BY r.role, r.job_id, r.repo
     ) g LEFT JOIN jobs j ON j.id = g.job_id`,
  ).bind(lane, since).all<RunGroup>();
  return json({
    lane, days, since,
    totals: sumOf(groups),
    projects: sumOf(groups.filter((g) => g.project_role === "plan" || g.project_role === "section")),
    by_role: sumBy(groups, "role").map(({ first, sums }) => ({ role: first.role, ...sums })),
    by_job: sumBy(groups, "job_id").slice(0, 20).map(({ first, sums }) => ({ job_id: first.job_id, title: first.title, repo: first.repo, ...sums })),
    by_repo: sumBy(groups, "repo").map(({ first, sums }) => ({ repo: first.repo, ...sums })),
  });
}

/** Timer: runs older than 30 days go into their job's kept usage; an open run that is not running any more (job finished, device quiet) ends as unknown. */
export async function pruneRuns(db: D1Database, nowMs: number): Promise<void> {
  await db.batch([
    ...keepAndDeleteRuns(db, iso(nowMs - RUN_KEEP_MS)),
    db.prepare(
      `UPDATE agent_runs SET ended_at = ?1, outcome = 'unknown', updated_at = ?1
       WHERE lane IN ('personal', 'work', 'hub') AND ended_at IS NULL
         AND (EXISTS (SELECT 1 FROM jobs j WHERE j.id = agent_runs.job_id AND j.state IN ${FINISHED})
           OR max(updated_at, COALESCE((SELECT d.last_seen_at FROM devices d WHERE d.id = agent_runs.device_id), '')) <= ?2)`,
    ).bind(iso(nowMs), iso(nowMs - RUN_STALE_MS)),
  ]);
}

export const runRoutes: Route[] = [
  { method: "POST", pattern: /^\/runs$/, bases: ["device"], handler: postRun },
  { method: "GET", pattern: /^\/runs$/, bases: ["device", "person"], handler: getRuns },
  { method: "GET", pattern: /^\/runs\/summary$/, bases: ["device", "person"], handler: summary },
];
