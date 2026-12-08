/** Local-time helpers. The Worker runs in UTC; settings times are HH:MM in settings.timezone. */

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Local date (YYYY-MM-DD), time (HH:MM) and weekday-free parts of `ms` in `tz`. */
export function local(ms: number, tz: string): { date: string; hhmm: string } {
  const p = Object.fromEntries(fmt(tz).formatToParts(ms).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}` };
}

export const hhmm = (ms: number, tz: string) => local(ms, tz).hhmm;
export const localDate = (ms: number, tz: string) => local(ms, tz).date;

/** "Tue 25 Nov 23:59" in tz. */
export function when(ms: number, tz: string): string {
  const d = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(ms);
  return `${d} ${hhmm(ms, tz)}`;
}

/** True when the local time of `ms` is inside [start, end) (wrapping past midnight). start = end means never. */
export function inWindow(ms: number, tz: string, start: string, end: string): boolean {
  if (start === end) return false;
  const t = hhmm(ms, tz);
  return start < end ? t >= start && t < end : t >= start || t < end;
}

export const iso = (ms: number) => new Date(ms).toISOString();

export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** `ms` read as a wall clock in tz, as if that clock were UTC (minute precision). */
function wall(ms: number, tz: string): number {
  const l = local(ms, tz);
  return Date.parse(`${l.date}T${l.hhmm}:00Z`);
}

/**
 * The UTC instant of local wall time `w` (a UTC-coded wall clock) in tz. A time the clocks skip (spring forward) moves
 * forward by the gap; a time that comes twice (fall back) is the earlier one.
 */
function fromWall(w: number, tz: string): number {
  const before = w - (wall(w - 86_400_000, tz) - (w - 86_400_000));
  const after = w - (wall(w + 86_400_000, tz) - (w + 86_400_000));
  const fits = [before, after].filter((t) => wall(t, tz) === w);
  return fits.length ? Math.min(...fits) : before;
}

/** The first instant after `nowMs` at local time hh:mm in tz, on `weekday` when given. */
export function nextDaily(at: string, nowMs: number, tz: string, weekday?: Weekday): number {
  const today = Date.parse(`${local(nowMs, tz).date}T${at}:00Z`);
  for (let k = 0; k <= 8; k++) {
    const w = today + k * 86_400_000;
    if (weekday && WEEKDAYS[new Date(w).getUTCDay()] !== weekday) continue;
    const t = fromWall(w, tz);
    if (t > nowMs) return t;
  }
  return NaN;
}

export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOCAL_DT = /^(\d{4}-\d{2}-\d{2})T(([01]\d|2[0-3]):[0-5]\d)(:00)?$/;
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** A time typed by a person: "HH:MM" (the next time it comes round), "YYYY-MM-DDTHH:MM" local, or ISO with a zone. NaN otherwise. */
export function parseLocal(s: string, nowMs: number, tz: string): number {
  if (HHMM.test(s)) return nextDaily(s, nowMs, tz);
  const m = LOCAL_DT.exec(s);
  if (m) {
    const w = Date.parse(`${m[1]}T${m[2]}:00Z`);
    return Number.isNaN(w) || new Date(w).toISOString().slice(0, 10) !== m[1] ? NaN : fromWall(w, tz);
  }
  return ZONED.test(s) ? Date.parse(s) : NaN;
}
