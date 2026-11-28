import { badBody, int, onlyKeys } from "./validate";

/** Shared contract v2 Settings. Local times are HH:MM in `timezone`. */
export interface Settings {
  timezone: string;
  summary_time: string;
  checkin_time: string;
  quiet_hours: { start: string; end: string };
  warn_due_within_hours: number;
  intake_stale_hours: number;
  heartbeat_stale_min: number;
  replan_url: string | null;
  email_to: string | null;
  /** v3.11: a personal-lane device may answer owner questions on personal jobs. */
  device_answer_personal: boolean;
  /** v3.11: a personal-lane device may approve or reject the personal jobs it created. */
  device_self_approve: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  timezone: "America/New_York",
  summary_time: "07:30",
  checkin_time: "21:00",
  quiet_hours: { start: "22:00", end: "07:00" },
  warn_due_within_hours: 24,
  intake_stale_hours: 12,
  heartbeat_stale_min: 5,
  replan_url: null,
  email_to: null,
  device_answer_personal: false,
  device_self_approve: false,
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function hhmm(v: unknown, name: string): string {
  if (typeof v !== "string" || !HHMM.test(v)) throw badBody(`${name} must be HH:MM (24 h)`);
  return v;
}

function timezone(v: unknown): string {
  if (typeof v !== "string" || !v) throw badBody("timezone must be an IANA time zone");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
  } catch {
    throw badBody("timezone must be an IANA time zone");
  }
  return v;
}

function bounded(v: unknown, name: string, max: number): number {
  const n = int(v, name, 1);
  if (n > max) throw badBody(`${name} must be at most ${max}`);
  return n;
}

/** Validates a partial Settings body; returns only the given keys, normalised. */
export function parseSettingsPatch(b: Record<string, unknown>): Partial<Settings> {
  onlyKeys(b, Object.keys(DEFAULT_SETTINGS));
  const out: Partial<Settings> = {};
  if ("timezone" in b) out.timezone = timezone(b.timezone);
  if ("summary_time" in b) out.summary_time = hhmm(b.summary_time, "summary_time");
  if ("checkin_time" in b) out.checkin_time = hhmm(b.checkin_time, "checkin_time");
  if ("quiet_hours" in b) {
    const q = b.quiet_hours;
    if (!q || typeof q !== "object" || Array.isArray(q)) throw badBody("quiet_hours must be {start, end}");
    const o = q as Record<string, unknown>;
    onlyKeys(o, ["start", "end"]);
    out.quiet_hours = { start: hhmm(o.start, "quiet_hours.start"), end: hhmm(o.end, "quiet_hours.end") };
  }
  if ("warn_due_within_hours" in b) out.warn_due_within_hours = bounded(b.warn_due_within_hours, "warn_due_within_hours", 168);
  if ("intake_stale_hours" in b) out.intake_stale_hours = bounded(b.intake_stale_hours, "intake_stale_hours", 720);
  if ("heartbeat_stale_min" in b) out.heartbeat_stale_min = bounded(b.heartbeat_stale_min, "heartbeat_stale_min", 1440);
  if ("replan_url" in b) {
    const u = b.replan_url;
    if (u !== null) {
      let ok = false;
      try {
        ok = typeof u === "string" && u.length <= 2000 && new URL(u).protocol === "https:";
      } catch {}
      if (!ok) throw badBody("replan_url must be an https URL or null");
    }
    out.replan_url = u as string | null;
  }
  if ("email_to" in b) {
    const e = b.email_to;
    if (e !== null && (typeof e !== "string" || e.length > 320 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e))) throw badBody("email_to must be an email address or null");
    out.email_to = e as string | null;
  }
  for (const k of ["device_answer_personal", "device_self_approve"] as const) {
    if (!(k in b)) continue;
    if (typeof b[k] !== "boolean") throw badBody(`${k} must be true or false`);
    out[k] = b[k];
  }
  return out;
}

export async function loadSettings(db: D1Database): Promise<Settings> {
  const row = await db.prepare("SELECT value FROM kv WHERE key = 'settings'").first<{ value: string }>();
  return { ...DEFAULT_SETTINGS, ...(row ? (JSON.parse(row.value) as Partial<Settings>) : {}) };
}
