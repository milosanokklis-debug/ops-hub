/** The hub timer (every minute). Each loop runs on its own, so one failing loop never stops the others. */
import { expireLeases } from "./lease";
import { progressCheck } from "./loops/progress";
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

export async function tick(env: Env, nowMs: number, _cron: string, _waitUntil: (p: Promise<unknown>) => void): Promise<void> {
  await runLoops([
    ["progress", () => progressCheck(env, nowMs)],
    ["lease", () => expireLeases(env.DB, nowMs)],
    // Delivery last, so this minute's notifications go out this minute.
    ["deliver", () => deliver(env, nowMs)],
  ]);
}
