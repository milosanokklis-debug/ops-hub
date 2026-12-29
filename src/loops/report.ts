/** Contract v3.120: the daily status report in each console's terminal 1. The hub writes it, so it uses no model. */
import type { ConsoleKey } from "../auth";
import { DAY_MS, fingerprint, gatherFacts, isEmpty, LANE_MAX, LANE_SHARE, lastReport, lastReportKey, writeReport, type LaneFacts, type LastReport } from "../reports";
import { loadSettings, type Settings } from "../settings";
import { iso } from "../time";
import { CONSOLE_KEYS, LANES } from "../validate";
import { claimRun, dueDate, releaseRun } from "./daily";

/** The loop runs every 5 minutes: a later time of day would have no run left before midnight. */
const LATEST = "23:55";
/** SQL: no turn is held in terminal 1 of the console `lane` (SQL too), and no owner message waits. */
const idle = (lane: string, now: number) => `EXISTS (SELECT 1 FROM consoles WHERE lane = ${lane} AND terminal = 1 AND closed_at IS NULL
  AND owner_waiting_at IS NULL AND (turn_id IS NULL OR turn_expires_at <= '${iso(now)}'))`;

/** Sends the report of every console whose time came, once a day; a busy console gets it on a later run. */
export async function statusReports(db: D1Database, now: number): Promise<void> {
  const settings = await loadSettings(db);
  const due = CONSOLE_KEYS.flatMap((key) => {
    const at = settings.report_times[key];
    const date = at && dueDate(settings, at < LATEST ? at : LATEST, now);
    return date ? [{ key, run: `report:${key}:${date}` }] : [];
  });
  if (due.length === 0) return;
  const { results: ready } = await db.prepare(
    `SELECT d.value ->> 'key' AS key, d.value ->> 'run' AS run FROM json_each(?) d
     WHERE NOT EXISTS (SELECT 1 FROM runs WHERE key = d.value ->> 'run') AND ${idle("d.value ->> 'key'", now)}`,
  ).bind(JSON.stringify(due)).all<{ key: ConsoleKey; run: string }>();
  for (const { key, run } of ready) {
    try {
      if (!(await claimRun(db, run, iso(now)))) continue;
      try {
        if (!(await send(db, key, settings, now))) await releaseRun(db, run);
      } catch (e) {
        await releaseRun(db, run);
        throw e;
      }
    } catch (e) {
      console.error(`status report of ${key} failed`, e);
    }
  }
}

/** The report of console `key`, when it says something new; false when the console got busy meanwhile. */
async function send(db: D1Database, key: ConsoleKey, settings: Settings, now: number): Promise<boolean> {
  const last = await lastReport(db, key);
  const since = last ? Date.parse(last.at) : now - DAY_MS;
  const all: LaneFacts[] = [];
  for (const lane of key === "concierge" ? LANES : [key]) all.push(await gatherFacts(db, lane, since, now));
  const hash = await fingerprint(all);
  if (hash === last?.hash && all.every((f) => f.finished.length === 0)) return true;

  const save = (guard: string) =>
    db.prepare(`INSERT INTO kv (key, value) SELECT ?, ? WHERE ${guard} ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
      .bind(lastReportKey(key), JSON.stringify({ hash, at: iso(now) } satisfies LastReport));
  if (all.every(isEmpty)) {
    await save("1").run();
    return true;
  }
  const text = all.map((f) => writeReport(f, settings.timezone, key === "concierge" ? LANE_SHARE : LANE_MAX)).join("\n\n");
  // One transaction: the message and its marker are both written, or neither.
  const guard = idle(`'${key}'`, now);
  const [message] = await db.batch([
    db.prepare(`INSERT INTO console_messages (lane, terminal, role, kind, body, created_at) SELECT ?, 1, 'console', 'text', ?, ? WHERE ${guard}`)
      .bind(key, JSON.stringify({ text, report: true }), iso(now)),
    save(guard),
  ]);
  return message.meta.changes > 0;
}
