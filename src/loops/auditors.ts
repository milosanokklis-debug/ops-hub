/** v3.42: the auditor scheduler (minute loop): sweep commands for lane-sweep, audit jobs for the other auditors. */
import { newToken } from "../events";
import { assertHubRepos } from "../hub-repos";
import { approvedJobInsert, type AuditorRow, CADENCE_MS, FINISHED, killSwitchOn } from "../routes/auditors";
import { iso } from "../time";

const HUB = "service:hub";
/** The repos each audit job works on: the first is the job's repo, the rest are related. */
const AUDIT_REPOS: Record<string, string[]> = {
  "agent-audit": ["milosanokklis-debug/ops-controller"],
  "hub-audit": ["milosanokklis-debug/ops-controller", "milosanokklis-debug/ops-hub"],
};
/** SQL on improvement_agents `a` with one bind, now: the auditor may run (enabled, due, self-test not failed, no job running). */
const DUE = `a.enabled = 1 AND a.next_run_at <= ? AND a.selftest_state IS NOT 'failed'
  AND NOT EXISTS (SELECT 1 FROM jobs WHERE auditor = a.key AND state NOT IN ${FINISHED})`;
const EARLY_DISK_GB = 15;
const EARLY_SWAP_PCT = 50;
const EARLY_EVERY_MS = 3600_000;

export async function auditorsLoop(db: D1Database, nowMs: number): Promise<boolean> {
  if (await killSwitchOn(db)) return false;
  const now = iso(nowMs);
  const { results } = await db.prepare(`SELECT * FROM improvement_agents a WHERE ${DUE} ORDER BY a.key = 'lane-sweep' DESC, a.key`).bind(now).all<AuditorRow>();
  const swept = await earlySweeps(db, nowMs);
  for (const a of results) {
    if (a.key === "lane-sweep") await scheduledSweep(db, a, nowMs);
    else if (AUDIT_REPOS[a.key]) await openAudit(db, a, AUDIT_REPOS[a.key], nowMs);
  }
  return swept || results.length > 0;
}

async function openAudit(db: D1Database, a: AuditorRow, repos: string[], nowMs: number): Promise<void> {
  await assertHubRepos(db, "hub", repos);
  const now = iso(nowMs);
  const title = `Audit cycle: ${a.key}`;
  await db.batch([
    ...approvedJobInsert(db, {
      id: crypto.randomUUID(), repo: repos[0], related: repos.slice(1), title, prompt: title, handoff: title, brief: title,
      agent: a.key, tier: "opus", mode: "light", auditor: a.key, key: `audit:${a.key}:${a.next_run_at}`, actor: HUB, at: now, token: newToken(),
    }, `EXISTS (SELECT 1 FROM improvement_agents a WHERE a.key = ? AND a.next_run_at = ? AND ${DUE})`, [a.key, a.next_run_at, now]),
    advance(db, a, nowMs),
  ]);
}

const advance = (db: D1Database, a: AuditorRow, nowMs: number) =>
  db.prepare("UPDATE improvement_agents SET last_run_at = ?1, next_run_at = ?2, updated_at = ?1 WHERE key = ?3 AND next_run_at = ?4")
    .bind(iso(nowMs), iso(nowMs + CADENCE_MS[a.cadence]), a.key, a.next_run_at);

/** One pending sweep per device; the commands_one_active index skips a device with a pending or running command. */
const sweepTo = (db: D1Database, ids: string[], at: string) =>
  ids.map((id) => db.prepare("INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by) VALUES (?, 'sweep', ?, 'pending', ?, ?)")
    .bind(crypto.randomUUID(), id, at, HUB));

async function scheduledSweep(db: D1Database, a: AuditorRow, nowMs: number): Promise<void> {
  const { results } = await db.prepare("SELECT id FROM devices ORDER BY created_at, id").all<{ id: string }>();
  await db.batch([...sweepTo(db, results.map((d) => d.id), iso(nowMs)), advance(db, a, nowMs)]);
}

/** A sweep for each device whose latest heartbeat shows low disk or high swap and that got no sweep in the last hour. */
async function earlySweeps(db: D1Database, nowMs: number): Promise<boolean> {
  const { results } = await db.prepare(
    `SELECT d.id FROM devices d JOIN heartbeats h ON h.id = (SELECT id FROM heartbeats WHERE device_id = d.id ORDER BY at DESC, id DESC LIMIT 1)
     WHERE (h.disk_free_gb < ?1 OR h.swap_pct > ?2)
       AND EXISTS (SELECT 1 FROM improvement_agents WHERE key = 'lane-sweep' AND enabled = 1 AND selftest_state IS NOT 'failed')
       AND NOT EXISTS (SELECT 1 FROM commands c WHERE c.device_id = d.id AND c.kind = 'sweep' AND c.created_at > ?3)`,
  ).bind(EARLY_DISK_GB, EARLY_SWAP_PCT, iso(nowMs - EARLY_EVERY_MS)).all<{ id: string }>();
  if (results.length) await db.batch(sweepTo(db, results.map((d) => d.id), iso(nowMs)));
  return results.length > 0;
}
