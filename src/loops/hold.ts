import type { Settings } from "../settings";
import { inWindow, iso } from "../time";

const M = 60_000;
const HORIZON_MS = 24 * 3_600_000;

/**
 * When a prompt may go out: null when now is free, else the first minute that is outside quiet hours and outside
 * every block (contract v2.9: prompts are held during a block and during quiet hours).
 */
export async function holdUntil(db: D1Database, s: Settings, nowMs: number): Promise<string | null> {
  const { results } = await db.prepare("SELECT start_at, end_at FROM blocks WHERE end_at > ? AND start_at < ? ORDER BY start_at")
    .bind(iso(nowMs), iso(nowMs + HORIZON_MS)).all<{ start_at: string; end_at: string }>();
  const spans = results.map((b) => [Date.parse(b.start_at), Date.parse(b.end_at)] as const);
  const busy = (t: number) => inWindow(t, s.timezone, s.quiet_hours.start, s.quiet_hours.end) || spans.some(([a, b]) => a <= t && t < b);
  if (!busy(nowMs)) return null;
  for (let t = Math.ceil(nowMs / M) * M; t < nowMs + HORIZON_MS; t += M) {
    // Jump to a block's end rather than walking through it.
    const inside = spans.find(([a, b]) => a <= t && t < b);
    if (inside) {
      t = Math.ceil(inside[1] / M) * M - M;
      continue;
    }
    if (!busy(t)) return iso(t);
  }
  return iso(nowMs + HORIZON_MS);
}
