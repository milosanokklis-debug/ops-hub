/** v3.42: the auditor scheduler (minute loop): opens audit jobs for the due auditors. */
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

export async function auditorsLoop(db: D1Database, nowMs: number): Promise<void> {
  if (await killSwitchOn(db)) return;
  const now = iso(nowMs);
  const { results } = await db.prepare(`SELECT * FROM improvement_agents a WHERE ${DUE}`).bind(now).all<AuditorRow>();
  for (const a of results) {
    const repos = AUDIT_REPOS[a.key];
    if (!repos) continue;
    await assertHubRepos(db, "hub", repos);
    const title = `Audit cycle: ${a.key}`;
    await db.batch([
      ...approvedJobInsert(db, {
        id: crypto.randomUUID(), repo: repos[0], related: repos.slice(1), title, prompt: title, handoff: title, brief: title,
        agent: a.key, tier: "opus", mode: "light", auditor: a.key, key: `audit:${a.key}:${a.next_run_at}`, actor: HUB, at: now, token: newToken(),
      }, `EXISTS (SELECT 1 FROM improvement_agents a WHERE a.key = ? AND a.next_run_at = ? AND ${DUE})`, [a.key, a.next_run_at, now]),
      db.prepare("UPDATE improvement_agents SET last_run_at = ?, next_run_at = ?, updated_at = ? WHERE key = ? AND next_run_at = ?")
        .bind(now, iso(nowMs + CADENCE_MS[a.cadence]), now, a.key, a.next_run_at),
    ]);
  }
}
