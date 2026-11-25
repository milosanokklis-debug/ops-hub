/** Nightly export (contract v2.9): every table as one JSON array in the R2 bucket BACKUP. */
import { eventDirect } from "./events";
import { claimRun } from "./loops/daily";
import { iso } from "./time";

export const BACKUP_AT_UTC = "07:17";
const PAGE = 5000;
/** Not exported: phone push tokens (phones re-register) and one-tap link hashes. */
const SKIP = ["push_tokens", "link_uses", "d1_migrations"];

/** Runs once a day at or after 07:17 UTC (a missed minute still backs up later that day). */
export async function nightlyExport(env: Env, nowMs: number): Promise<void> {
  const db = env.DB;
  const at = iso(nowMs);
  const date = at.slice(0, 10);
  const hhmm = at.slice(11, 16);
  if (hhmm < BACKUP_AT_UTC) return;
  if (!env.BACKUP) {
    // Said once a day, at the set minute.
    if (hhmm === BACKUP_AT_UTC) await eventDirect(db, `backup:${date}`, { at, actor: "hub", type: "backup.skipped" }, { reason: "no BACKUP bucket" }).run();
    return;
  }
  if (!(await claimRun(db, `backup:${date}`, at))) return;
  try {
    const { results: tables } = await db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_' ORDER BY name",
    ).all<{ name: string }>();
    let rows = 0;
    let n = 0;
    for (const { name } of tables) {
      if (SKIP.includes(name)) continue;
      n++;
      // Table names come from sqlite_master, never from input. Read in pages to stay inside D1's result limits.
      const q = `"${name.replace(/"/g, '""')}"`;
      const parts: string[] = [];
      for (let last = -1; ; ) {
        const { results } = await db.prepare(`SELECT rowid AS _rowid, * FROM ${q} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`).bind(last).all<Record<string, unknown>>();
        for (const r of results) {
          last = r._rowid as number;
          delete r._rowid;
          parts.push(JSON.stringify(r));
        }
        if (results.length < PAGE) break;
      }
      rows += parts.length;
      await env.BACKUP.put(`backups/${date}/${name}.json`, `[${parts.join(",")}]`, { httpMetadata: { contentType: "application/json" } });
    }
    await eventDirect(db, `backup:${date}`, { at, actor: "hub", type: "backup.done" }, { tables: n, rows }).run();
  } catch (e) {
    // Not retried today (the run stays claimed), but the log says so.
    await eventDirect(db, `backup:${date}`, { at, actor: "hub", type: "backup.failed" }, { error: e instanceof Error ? e.message.slice(0, 200) : "error" }).run();
  }
}
