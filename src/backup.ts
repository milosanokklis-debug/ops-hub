/** Nightly export (contract v2.9): every table as one JSON array in the R2 bucket BACKUP. */
import { eventDirect } from "./events";
import { iso } from "./time";

export async function nightlyExport(env: Env, nowMs: number): Promise<void> {
  const db = env.DB;
  const date = iso(nowMs).slice(0, 10);
  const at = iso(nowMs);
  if (!env.BACKUP) {
    await eventDirect(db, `backup:${date}`, { at, actor: "hub", type: "backup.skipped" }, { reason: "no BACKUP bucket" }).run();
    return;
  }
  const { results: tables } = await db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations' ORDER BY name",
  ).all<{ name: string }>();
  let rows = 0;
  for (const { name } of tables) {
    // Table names come from sqlite_master, never from input.
    const { results } = await db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all();
    rows += results.length;
    await env.BACKUP.put(`backups/${date}/${name}.json`, JSON.stringify(results), { httpMetadata: { contentType: "application/json" } });
  }
  await eventDirect(db, `backup:${date}`, { at, actor: "hub", type: "backup.done" }, { tables: tables.length, rows }).run();
}
