/** The hub timer (every minute). Each loop runs on its own, so one failing loop never stops the others. */
import { processDeliveries } from "./github";
import { sweepCommands } from "./routes/commands";
import { expireLeases } from "./lease";
import { pruneHistory } from "./prune";
import { pruneRuns } from "./routes/runs";
import { afterFixLoop } from "./loops/afterfix";
import { auditorsLoop } from "./loops/auditors";
import { eveningCheckin } from "./loops/checkin";
import { opsAlerts } from "./loops/ops";
import { progressCheck } from "./loops/progress";
import { morningSummary } from "./loops/summary";
import { deadlineWarnings, WARN_EVERY_MIN } from "./loops/warn";
import { deliver } from "./notify";
import { projectsLoop } from "./projects";
import { bumpChanges } from "./changes";
import { iso } from "./time";
import { pruneUsage, rollupUsage } from "./usage";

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

export async function tick(env: Env, nowMs: number, _cron: string, waitUntil: (p: Promise<unknown>) => void): Promise<void> {
  // v3.43: the heavier loops run every 5 minutes to stay under the D1 daily read limit.
  const fiveMin = new Date(nowMs).getUTCMinutes() % 5 === 0;
  // v3.43: loops that changed what pollers read bump the change stamp once, after all loops.
  let changed = false;
  const note = (did: boolean) => { changed ||= did; };
  await runLoops([
    ["progress", () => progressCheck(env, nowMs)],
    ["warn", async () => { if (new Date(nowMs).getUTCMinutes() % WARN_EVERY_MIN === 0) await deadlineWarnings(env, nowMs); }],
    ["summary", () => morningSummary(env, nowMs)],
    ["checkin", () => eveningCheckin(env, nowMs, waitUntil)],
    ["ops", async () => { if (fiveMin) await opsAlerts(env, nowMs); }],
    ["github", async () => note(await processDeliveries(env, nowMs))],
    ["lease", async () => note(await expireLeases(env.DB, nowMs))],
    ["commands", async () => note(await sweepCommands(env.DB, nowMs))],
    // Before "runs": a day's totals are final before its raw runs are pruned.
    ["usage", async () => {
      const min = new Date(nowMs).getUTCMinutes();
      if (min % 15 === 0) await rollupUsage(env.DB, nowMs);
      if (min === 0) await pruneUsage(env.DB, nowMs);
    }],
    ["runs", async () => { if (new Date(nowMs).getUTCMinutes() === 0) await pruneRuns(env.DB, nowMs); }],
    ["prune", async () => { if (new Date(nowMs).getUTCMinutes() === 0) await pruneHistory(env.DB, nowMs); }],
    ["projects", async () => { if (fiveMin) note(await projectsLoop(env.DB, nowMs)); }],
    ["auditors", async () => { if (fiveMin) note(await auditorsLoop(env.DB, nowMs)); }],
    ["afterfix", async () => { if (fiveMin) await afterFixLoop(env.DB, nowMs); }],
    // Delivery last, so this minute's notifications go out this minute.
    ["deliver", () => deliver(env, nowMs)],
    ["changes", async () => { if (changed) await bumpChanges(env.DB); }],
    ["cron", () => env.DB.prepare("INSERT INTO kv (key, value) VALUES ('cron_last_run', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(iso(nowMs)).run()],
  ]);
}
