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
