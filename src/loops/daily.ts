import type { Settings } from "../settings";
import { hhmm, localDate } from "../time";

const LATE_MIN = 180;
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** The local date when `at` (HH:MM) passed less than 3 hours ago today, else null. */
export function dueDate(s: Settings, at: string, nowMs: number): string | null {
  const diff = minutes(hhmm(nowMs, s.timezone)) - minutes(at);
  return diff >= 0 && diff < LATE_MIN ? localDate(nowMs, s.timezone) : null;
}

export async function releaseRun(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM runs WHERE key = ?").bind(key).run();
}

/** Claims the once-only run `key`; false when it already ran. */
export async function claimRun(db: D1Database, key: string, at: string): Promise<boolean> {
  return !!(await db.prepare("INSERT INTO runs (key, at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING RETURNING key").bind(key, at).first());
}
