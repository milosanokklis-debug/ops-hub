/** v3.42: the auditor scheduler (minute loop): sweep commands for lane-sweep, audit jobs for the other auditors. */
import { newToken } from "../events";
import { assertHubRepos } from "../hub-repos";
import { approvedJobInsert, AUDIT_REPOS, type AuditorRow, BLOCKED_REASON, CADENCE_MS, FINISHED } from "../routes/auditors";
import { iso } from "../time";

const HUB = "service:hub";
/** SQL on improvement_agents `a` with one bind, now: the auditor is due and nothing blocks it. */
const DUE = `a.next_run_at <= ? AND (${BLOCKED_REASON}) IS NULL`;
const EARLY_DISK_GB = 15;
const EARLY_SWAP_PCT = 50;
const EARLY_EVERY_MS = 3600_000;
const BACKOFF_SWAP_RISE = 10;
const BACKOFF_DISK_GB = 5;

/** Runs each enabled, due auditor; one blocked records its reason as last_skip_reason (written only when it changes). */
export async function auditorsLoop(db: D1Database, nowMs: number): Promise<boolean> {
  const now = iso(nowMs);
  await db.prepare(`UPDATE improvement_agents SET current_target = NULL, updated_at = ? WHERE current_target IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.auditor = improvement_agents.key AND j.state NOT IN ${FINISHED})`).bind(now).run();
  const { results } = await db.prepare(`SELECT a.*, ${BLOCKED_REASON} AS reason FROM improvement_agents a WHERE a.enabled = 1 AND a.next_run_at <= ?
    ORDER BY a.key = 'lane-sweep' DESC, a.key`).bind(now).all<AuditorRow & { reason: string | null }>();
  const skipped = results.filter((a) => a.reason !== null && a.reason !== a.last_skip_reason);
  if (skipped.length) await db.batch(skipped.map((a) =>
    db.prepare("UPDATE improvement_agents SET last_skip_reason = ?, last_skip_at = ?, updated_at = ? WHERE key = ?").bind(a.reason, now, now, a.key)));
  const ready = results.filter((a) => a.reason === null);
  const swept = await earlySweeps(db, nowMs);
  for (const a of ready) {
    try {
      if (a.key === "lane-sweep") await scheduledSweep(db, a, nowMs);
      else if (Object.hasOwn(AUDIT_REPOS, a.key)) await openAudit(db, a, AUDIT_REPOS[a.key], nowMs);
    } catch (e) {
      console.error(`auditor ${a.key} failed to schedule`, e);
    }
  }
  return swept || ready.length > 0 || skipped.length > 0;
}

async function openAudit(db: D1Database, a: AuditorRow, repos: string[], nowMs: number): Promise<void> {
  await assertHubRepos(db, "hub", repos);
  const now = iso(nowMs);
  const title = `Audit cycle: ${a.key}`;
  await db.batch([
    ...approvedJobInsert(db, {
      id: crypto.randomUUID(), repo: repos[0], related: repos.slice(1), title, prompt: title, handoff: title, brief: title,
      agent: a.key, tier: "opus", mode: "light", auditor: a.key, key: `audit:${a.key}:${a.next_run_at}`, actor: HUB, at: now, token: newToken(), purpose: "audit",
    }, `EXISTS (SELECT 1 FROM improvement_agents a WHERE a.key = ? AND a.next_run_at = ? AND ${DUE})`, [a.key, a.next_run_at, now]),
    advance(db, a, nowMs),
  ]);
}

const advance = (db: D1Database, a: AuditorRow, nowMs: number) =>
  db.prepare(`UPDATE improvement_agents SET last_run_at = ?1, next_run_at = ?2, updated_at = ?1, last_skip_reason = NULL, last_skip_at = NULL
    WHERE key = ?3 AND next_run_at = ?4`)
    .bind(iso(nowMs), iso(nowMs + CADENCE_MS[a.cadence]), a.key, a.next_run_at);

/** One pending sweep per device; the commands_one_active index skips a device with a pending or running command. */
const sweepTo = (db: D1Database, ids: string[], at: string, reason: "scheduled" | "early") =>
  ids.map((id) => db.prepare("INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, 'sweep', ?, 'pending', ?, ?, ?)")
    .bind(crypto.randomUUID(), id, at, HUB, reason));

async function scheduledSweep(db: D1Database, a: AuditorRow, nowMs: number): Promise<void> {
  const { results } = await db.prepare("SELECT id FROM devices ORDER BY created_at, id").all<{ id: string }>();
  await db.batch([...sweepTo(db, results.map((d) => d.id), iso(nowMs), "scheduled"), advance(db, a, nowMs)]);
}

/**
 * A sweep for each device whose latest heartbeat shows low disk or high swap and that got no sweep in the last hour.
 * Back-off: after an early sweep that freed nothing, none until the lane-sweep cadence has passed since it was sent,
 * unless swap rose BACKOFF_SWAP_RISE points over its swap_after or disk fell below BACKOFF_DISK_GB.
 */
async function earlySweeps(db: D1Database, nowMs: number): Promise<boolean> {
  const cadenceCutoff = Object.fromEntries(Object.entries(CADENCE_MS).map(([k, ms]) => [k, iso(nowMs - ms)]));
  const { results } = await db.prepare(
    `SELECT d.id FROM devices d
     JOIN heartbeats h ON h.id = (SELECT id FROM heartbeats WHERE device_id = d.id ORDER BY at DESC, id DESC LIMIT 1)
     JOIN improvement_agents a ON a.key = 'lane-sweep' AND (${BLOCKED_REASON}) IS NULL
     WHERE (h.disk_free_gb < ?1 OR h.swap_pct > ?2)
       AND NOT EXISTS (SELECT 1 FROM commands c WHERE c.device_id = d.id AND c.kind = 'sweep' AND c.created_at > ?3)
       AND NOT EXISTS (SELECT 1 FROM sweeps s JOIN commands c ON c.id = s.command_id
         WHERE s.id = (SELECT id FROM sweeps WHERE device_id = d.id AND dry_run = 0 AND trigger = 'early' ORDER BY created_at DESC, id DESC LIMIT 1)
           AND COALESCE(s.freed_count, 0) = 0 AND c.created_at > json_extract(?4, '$.' || a.cadence)
           AND NOT COALESCE(h.swap_pct >= s.swap_after + ?5, 0) AND NOT COALESCE(h.disk_free_gb < ?6, 0))`,
  ).bind(EARLY_DISK_GB, EARLY_SWAP_PCT, iso(nowMs - EARLY_EVERY_MS), JSON.stringify(cadenceCutoff), BACKOFF_SWAP_RISE, BACKOFF_DISK_GB).all<{ id: string }>();
  if (results.length) await db.batch(sweepTo(db, results.map((d) => d.id), iso(nowMs), "early"));
  return results.length > 0;
}
