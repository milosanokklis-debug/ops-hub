/** v3.41: admin reads (usage totals and hub health) for the owner and hub-lane devices. */
import { d1Today } from "../d1-budget";
import { loadSettings } from "../settings";
import { iso } from "../time";
import { json } from "../http";
import { loadHubRepos } from "../hub-repos";
import type { Ctx, Route } from "../router";
import { LANES, oneOf } from "../validate";
import { forbidden } from "./jobs/shared";
import { TIMERS } from "./devices";

/** v3.41: a person (not a console turn) or a hub-lane device; anyone else gets 403 forbidden. */
export function assertAdmin(c: Ctx): void {
  const k = c.caller;
  if (k.console || k.turnToken !== undefined) throw forbidden("a console turn cannot read admin routes");
  if (k.kind === "person" || k.lane === "hub") return;
  throw forbidden("admin routes are for the owner and hub-lane devices");
}

const BY = ["agent", "role", "lane", "repo", "model", "project"] as const;
const RANGES = { "1d": 1, "7d": 7, "30d": 30, "1y": 365 } as const;
const SUMS = `sum(runs) AS runs, sum(failures) AS failures, sum(tokens) AS tokens, sum(input_tokens) AS input_tokens,
  sum(output_tokens) AS output_tokens, sum(cache_read_tokens) AS cache_read_tokens, sum(cache_write_tokens) AS cache_write_tokens,
  sum(cost_usd) AS cost_usd, sum(num_turns) AS num_turns, sum(duration_ms) AS duration_ms`;
const ZERO = { runs: 0, failures: 0, tokens: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, num_turns: 0, duration_ms: 0 };

const keyed = <T extends { key: string }>(rows: T[]) => rows.map((r) => ({ ...r, key: r.key === "" ? null : r.key }));

async function usage(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const q = c.url.searchParams;
  const by = oneOf(q.get("by"), "by", BY);
  const range = oneOf(q.get("range"), "range", Object.keys(RANGES) as (keyof typeof RANGES)[]);
  const lane = q.get("lane") === null ? null : oneOf(q.get("lane"), "lane", LANES);
  const since = iso(c.now - (RANGES[range] - 1) * 86_400_000).slice(0, 10);
  const db = c.env.DB;
  const where = "WHERE day >= ?1 AND (?2 IS NULL OR lane = ?2)";
  const key = by === "agent" ? "CASE WHEN agent = '' THEN 'unknown (' || role || ')' ELSE agent END" : by;
  const [totals, rows, days] = await db.batch([
    db.prepare(`SELECT ${SUMS} FROM usage_daily ${where}`).bind(since, lane),
    db.prepare(`SELECT ${key} AS key, ${SUMS} FROM usage_daily ${where} GROUP BY 1 ORDER BY cost_usd DESC, key`).bind(since, lane),
    db.prepare(`SELECT day, ${key} AS key, sum(runs) AS runs, sum(tokens) AS tokens, sum(cost_usd) AS cost_usd, sum(failures) AS failures
      FROM usage_daily ${where} GROUP BY day, 2 ORDER BY day, key`).bind(since, lane),
  ]);
  const t = totals.results[0] as Record<string, number | null>;
  const d1 = await d1Today(db, c.now, await loadSettings(db));
  // a669afb0: today's 15 largest D1 readers; reads today's d1_usage_keys rows (one per key seen, about 100).
  const { results: top } = await db.prepare(
    "SELECT key, rows_read, rows_written, calls FROM d1_usage_keys WHERE day = ? ORDER BY rows_read DESC, key LIMIT 15",
  ).bind(d1.day).all();
  return json({
    by, range, since_day: since,
    totals: t.runs === null ? ZERO : t,
    rows: keyed(rows.results as { key: string }[]),
    days: keyed(days.results as { key: string }[]),
    d1: { ...d1, top },
  });
}

interface Beat { device_id: string; at: string; cpu_pct: number | null; mem_pct: number | null; swap_pct: number | null; disk_free_gb: number | null; load1: number | null }
interface DeviceRow { id: string; name: string; lane: string; at: string | null; units: string | null; timers: string | null }

const RED = ["failure", "timed_out", "startup_failure"];
const metricsOf = (b: Beat) => ({ cpu_pct: b.cpu_pct, mem_pct: b.mem_pct, swap_pct: b.swap_pct, disk_free_gb: b.disk_free_gb, load1: b.load1 });

async function health(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const db = c.env.DB;
  const BEAT = "h.device_id, h.at, h.cpu_pct, h.mem_pct, h.swap_pct, h.disk_free_gb, h.load1";
  const [cron, devices, history, outbox, feeds, ci, auditors] = await db.batch([
    db.prepare("SELECT value FROM kv WHERE key = 'cron_last_run'"),
    db.prepare(
      `SELECT d.id, d.name, d.lane, ${BEAT}, h.units, h.timers FROM devices d
       LEFT JOIN heartbeats h ON h.id = (SELECT id FROM heartbeats WHERE device_id = d.id ORDER BY at DESC, id DESC LIMIT 1)
       ORDER BY d.created_at, d.id`,
    ),
    // v3.55: hourly points from heartbeat_hourly, at most 168 rows per device, about 500 rows a call (480 calls a day).
    // CROSS JOIN keeps devices outer; each device's rows then come in primary-key (hour) order, with no sort.
    db.prepare(
      `SELECT r.device_id, r.hour AS at, r.cpu_pct, r.mem_pct, r.swap_pct, r.disk_free_gb, r.load1
       FROM devices d CROSS JOIN heartbeat_hourly r ON r.device_id = d.id AND r.hour > ?`,
    ).bind(iso(c.now - 7 * 86_400_000)),
    // Not yet delivered, as deliver() in notify.ts picks them up: queued, or held for a retry.
    db.prepare("SELECT count(*) AS pending, min(created_at) AS oldest_at FROM notifications WHERE state IN ('queued', 'held')"),
    db.prepare(
      `SELECT f.device_id, d.name AS device_name, f.feed, f.last_success_at, f.last_error_at, f.last_error, f.items, f.updated_at
       FROM feed_health f JOIN devices d ON d.id = f.device_id ORDER BY f.feed, d.name`,
    ),
    db.prepare("SELECT repo, workflow, conclusion, run_url, updated_at FROM ci_status ORDER BY repo, workflow"),
    // SQLite takes the bare outcome from the row holding max(started_at).
    db.prepare("SELECT agent, max(started_at) AS last_run_at, outcome AS last_outcome FROM agent_runs WHERE role = 'auditor' GROUP BY agent ORDER BY agent"),
  ]);
  const byDevice = new Map<string, object[]>();
  for (const b of history.results as unknown as Beat[]) {
    const list = byDevice.get(b.device_id) ?? [];
    list.push({ at: b.at, ...metricsOf(b) });
    byDevice.set(b.device_id, list);
  }
  const hub = new Set((await loadHubRepos(db)).map((r) => r.toLowerCase()));
  return json({
    at: iso(c.now),
    cron: { last_run_at: (cron.results[0] as { value: string } | undefined)?.value ?? null },
    devices: (devices.results as unknown as (DeviceRow & Beat)[]).map((d) => ({
      id: d.id, name: d.name, lane: d.lane, last_heartbeat_at: d.at,
      metrics: d.at === null ? null : metricsOf(d),
      units: d.units === null ? null : JSON.parse(d.units),
      timers: d.timers === null ? null : { ...Object.fromEntries(TIMERS.map((t) => [t, null])), ...JSON.parse(d.timers) },
      metrics_history: byDevice.get(d.id) ?? [],
    })),
    outbox: outbox.results[0],
    feeds: feeds.results,
    ci: (ci.results as { repo: string; conclusion: string | null }[])
      .filter((r) => hub.has(r.repo.toLowerCase()))
      .map((r) => ({ ...r, red: RED.includes(r.conclusion ?? "") })),
    auditors: auditors.results,
  });
}

export const adminRoutes: Route[] = [
  { method: "GET", pattern: /^\/admin\/usage$/, bases: ["device", "person"], handler: usage },
  { method: "GET", pattern: /^\/admin\/health$/, bases: ["device", "person"], handler: health },
];
