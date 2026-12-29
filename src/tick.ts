/** The hub timer (every minute). Each loop runs on its own, so one failing loop never stops the others. */
import { processDeliveries } from "./github";
import { sweepCommands } from "./routes/commands";
import { sweepPcAgentRuns } from "./routes/pc-agents";
import { expireLeases } from "./lease";
import { pruneHistory } from "./prune";
import { pruneRuns } from "./routes/runs";
import { afterFixLoop } from "./loops/afterfix";
import { auditorsLoop } from "./loops/auditors";
import { checksLoop } from "./loops/checks";
import { scheduledLoop } from "./loops/scheduled";
import { eveningCheckin } from "./loops/checkin";
import { opsAlerts } from "./loops/ops";
import { progressCheck } from "./loops/progress";
import { morningSummary } from "./loops/summary";
import { deadlineWarnings, WARN_EVERY_MIN } from "./loops/warn";
import { d1Today, meter } from "./d1-budget";
import { deliver, enqueue } from "./notify";
import { loadSettings } from "./settings";
import { projectsLoop } from "./projects";
import { raiseWaiting } from "./queue-level";
import { bumpChanges } from "./changes";
import { iso } from "./time";
import { pruneUsage, rollupUsage } from "./usage";
import { rollupHeartbeats } from "./heartbeat-rollup";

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

/** The tick's loops in order, each counting its D1 rows under `loop:<name>`; the D1 budget test (test/d1-budget-loops.test.ts) runs each one on its own. */
export function hubLoops(env: Env, nowMs: number, waitUntil: (p: Promise<unknown>) => void): Loop[] {
  // v3.43: the heavier loops run every 5 minutes to stay under the D1 daily read limit.
  const fiveMin = new Date(nowMs).getUTCMinutes() % 5 === 0;
  // v3.43: loops that changed what pollers read bump the change stamp once, after all loops.
  let changed = false;
  const note = (did: boolean) => { changed ||= did; };
  const loops: [string, (env: Env) => Promise<unknown>][] = [
    // a669afb0: every 5 minutes; progressCheck looks back 24 hours, so blocks ending in the skipped minutes are still asked about.
    ["progress", async (env) => { if (fiveMin) await progressCheck(env, nowMs); }],
    ["warn", async (env) => { if (new Date(nowMs).getUTCMinutes() % WARN_EVERY_MIN === 0) await deadlineWarnings(env, nowMs); }],
    ["summary", (env) => morningSummary(env, nowMs)],
    ["checkin", (env) => eveningCheckin(env, nowMs, waitUntil)],
    ["ops", async (env) => { if (fiveMin) await opsAlerts(env, nowMs); }],
    ["github", async (env) => note(await processDeliveries(env, nowMs))],
    ["lease", async (env) => note(await expireLeases(env.DB, nowMs))],
    ["commands", async (env) => note(await sweepCommands(env.DB, nowMs))],
    ["pcagents", async (env) => { if (fiveMin) note(await sweepPcAgentRuns(env.DB, nowMs)); }],
    // Before "runs": a day's totals are final before its raw runs are pruned.
    ["usage", async (env) => {
      const min = new Date(nowMs).getUTCMinutes();
      if (min % 15 === 0) await rollupUsage(env.DB, nowMs);
      if (min === 0) await pruneUsage(env.DB, nowMs);
    }],
    ["heartbeats", async (env) => { if (new Date(nowMs).getUTCMinutes() % 15 === 0) await rollupHeartbeats(env.DB, nowMs); }],
    ["runs", async (env) => { if (new Date(nowMs).getUTCMinutes() === 0) await pruneRuns(env.DB, nowMs); }],
    ["prune", async (env) => { if (new Date(nowMs).getUTCMinutes() === 0) await pruneHistory(env.DB, nowMs); }],
    ["projects", async (env) => { if (fiveMin) note(await projectsLoop(env.DB, nowMs)); }],
    ["auditors", async (env) => { if (fiveMin) note(await auditorsLoop(env.DB, nowMs)); }],
    ["scheduled", async (env) => { if (fiveMin) note(await scheduledLoop(env.DB, nowMs)); }],
    ["afterfix", async (env) => { if (fiveMin) await afterFixLoop(env.DB, nowMs); }],
    ["checks", async (env) => { if (fiveMin) note(await checksLoop(env.DB, nowMs)); }],
    ["queue", async (env) => { if (new Date(nowMs).getUTCMinutes() === 0) note(await raiseWaiting(env.DB, nowMs)); }],
    // Delivery last, so this minute's notifications go out this minute.
    ["deliver", (env) => deliver(env, nowMs)],
    ["changes", async (env) => { if (changed) await bumpChanges(env.DB); }],
    ["cron", (env) => env.DB.prepare("INSERT INTO kv (key, value) VALUES ('cron_last_run', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(iso(nowMs)).run()],
  ];
  return loops.map(([name, run]) => [name, () => run(meter(env, `loop:${name}`))]);
}

/** v3.45: the loops that keep jobs, leases, commands and notifications moving; they run even past the D1 guard. */
const ESSENTIAL = new Set(["github", "lease", "commands", "deliver", "changes", "summary", "checkin"]);

/** Past d1_guard_pct of the daily read limit only the essential loops run, and the owner gets one warning a day.
 * A failed guard read runs every loop (the limit fails open). */
async function guarded(env: Env, nowMs: number, loops: Loop[]): Promise<Loop[]> {
  try {
    const d1 = await d1Today(env.DB, nowMs, await loadSettings(env.DB));
    if (!d1.paused) return loops;
    const pct = Math.round((d1.rows_read / d1.limit) * 100);
    await env.DB.batch(enqueue(env.DB, {
      kind: "warning", dedupe_key: `d1budget:${d1.day}`, title: "Hub D1 reads high",
      body: `Hub D1 reads at ${pct}% of the daily limit; non-essential loops paused until 00:00 UTC`,
    }, nowMs));
    return loops.filter(([name]) => ESSENTIAL.has(name));
  } catch (e) {
    console.error("d1 guard failed; running every loop", e);
    return loops;
  }
}

export async function tick(env: Env, nowMs: number, _cron: string, waitUntil: (p: Promise<unknown>) => void): Promise<void> {
  await runLoops(await guarded(meter(env, "loop:guard"), nowMs, hubLoops(env, nowMs, waitUntil)));
}
