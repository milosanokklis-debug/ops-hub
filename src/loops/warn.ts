/** Missed-deadline warning (contract v2.9). Never for kind email; once per task and deadline. */
import { enqueue } from "../notify";
import { loadSettings, type Settings } from "../settings";
import { inWindow, iso, when } from "../time";

const M = 60_000;
const H = 60 * M;
const SLOT_MS = 30 * M;
const STEP_MS = 15 * M;
const HORIZON_MS = 7 * 24 * H;
/** The tick runs this loop every WARN_EVERY_MIN minutes; each run also takes deadlines that passed since the last. */
export const WARN_EVERY_MIN = 5;

const hours = (ms: number) => (ms < H ? "less than an hour" : `about ${Math.round(ms / H)} hour${Math.round(ms / H) === 1 ? "" : "s"}`);

/** The first 30 free minutes from now (15-minute steps) outside blocks, calendar events and quiet hours. */
export async function nextFreeSlot(db: D1Database, s: Settings, nowMs: number): Promise<number | null> {
  const [b, e] = await db.batch([
    db.prepare("SELECT start_at, end_at FROM blocks WHERE end_at > ? AND start_at < ?").bind(iso(nowMs), iso(nowMs + HORIZON_MS)),
    db.prepare("SELECT start_at, end_at FROM calendar_events WHERE end_at > ? AND start_at < ?").bind(iso(nowMs), iso(nowMs + HORIZON_MS)),
  ]);
  const busy = [...(b.results as { start_at: string; end_at: string }[]), ...(e.results as { start_at: string; end_at: string }[])].map(
    (x) => [Date.parse(x.start_at), Date.parse(x.end_at)] as const,
  );
  const quiet = (t: number) => inWindow(t, s.timezone, s.quiet_hours.start, s.quiet_hours.end);
  for (let t = Math.ceil(nowMs / STEP_MS) * STEP_MS; t < nowMs + HORIZON_MS; t += STEP_MS) {
    const end = t + SLOT_MS;
    if (busy.some(([a, z]) => a < end && z > t)) continue;
    if (quiet(t) || quiet(end - M)) continue;
    return t;
  }
  return null;
}

/** A release time when now is in quiet hours (warnings wait for them to end), else null. */
function quietHold(s: Settings, nowMs: number): string | null {
  if (!inWindow(nowMs, s.timezone, s.quiet_hours.start, s.quiet_hours.end)) return null;
  for (let t = Math.ceil(nowMs / M) * M; t < nowMs + 24 * H; t += M) if (!inWindow(t, s.timezone, s.quiet_hours.start, s.quiet_hours.end)) return iso(t);
  return null;
}

export async function deadlineWarnings(env: Env, nowMs: number): Promise<void> {
  const db = env.DB;
  const s = await loadSettings(db);
  const { results } = await db.prepare(
    `SELECT t.id, t.title, t.due_at, t.estimate_min, t.status,
            EXISTS (SELECT 1 FROM progress p WHERE p.task_id = t.id) AS has_progress
     FROM tasks t
     WHERE t.status IN ('open', 'in_progress') AND t.kind != 'email' AND t.due_at IS NOT NULL AND t.due_at > ? AND t.due_at < ?
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = 'warn:' || t.id || ':' || t.due_at)
     ORDER BY t.due_at LIMIT 200`,
  ).bind(iso(nowMs - WARN_EVERY_MIN * M), iso(nowMs + HORIZON_MS)).all<{ id: string; title: string; due_at: string; estimate_min: number | null; status: string; has_progress: number }>();
  let slot: number | null | undefined;
  for (const t of results) {
    const left = Date.parse(t.due_at) - nowMs;
    let reason: string | null = null;
    if (left <= 0) {
      reason = "The deadline has passed.";
    } else if (t.estimate_min !== null && left < t.estimate_min * M) {
      const l = hours(left);
      reason = `${l[0].toUpperCase()}${l.slice(1)} left and ${hours(t.estimate_min * M)} of work.`;
    } else if (left < s.warn_due_within_hours * H && t.status === "open" && !t.has_progress) {
      reason = `Due within ${s.warn_due_within_hours} hours with no progress.`;
    }
    if (!reason) continue;
    if (slot === undefined) slot = await nextFreeSlot(db, s, nowMs);
    const slotText = slot === null ? "No free slot found in the next 7 days." : `Next free slot: ${when(slot, s.timezone)}.`;
    await db.batch(
      enqueue(db, {
        kind: "warning",
        dedupe_key: `warn:${t.id}:${t.due_at}`,
        title: `Deadline at risk: ${t.title}`,
        body: `${t.title} is due ${when(Date.parse(t.due_at), s.timezone)}. ${reason} ${slotText}`,
        hold_until: quietHold(s, nowMs),
      }, nowMs),
    );
  }
}
