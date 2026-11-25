/** The hub timer (every minute). Each loop runs on its own, so one failing loop never stops the others. */
import { nightlyExport } from "./backup";
import { processDeliveries } from "./github";
import { expireLeases } from "./lease";
import { eveningCheckin } from "./loops/checkin";
import { opsAlerts } from "./loops/ops";
import { progressCheck } from "./loops/progress";
import { morningSummary } from "./loops/summary";
import { deadlineWarnings } from "./loops/warn";
import { deliver } from "./notify";

export type Loop = [name: string, run: () => Promise<unknown>];

export async function runLoops(loops: Loop[]): Promise<void> {
  for (const [name, run] of loops) {
    try {
      await run();
    } catch (e) {
      console.error(`loop ${name} failed`, e);
    }
  }
}

/** The nightly export's own cron (07:17 UTC). */
export const BACKUP_CRON = "17 7 * * *";

export async function tick(env: Env, nowMs: number, cron: string, waitUntil: (p: Promise<unknown>) => void): Promise<void> {
  if (cron === BACKUP_CRON) return runLoops([["backup", () => nightlyExport(env, nowMs)]]);
  await runLoops([
    ["progress", () => progressCheck(env, nowMs)],
    ["warn", () => deadlineWarnings(env, nowMs)],
    ["summary", () => morningSummary(env, nowMs)],
    ["checkin", () => eveningCheckin(env, nowMs, waitUntil)],
    ["ops", () => opsAlerts(env, nowMs)],
    ["github", () => processDeliveries(env, nowMs)],
    ["lease", () => expireLeases(env.DB, nowMs)],
    // Delivery last, so this minute's notifications go out this minute.
    ["deliver", () => deliver(env, nowMs)],
  ]);
}
