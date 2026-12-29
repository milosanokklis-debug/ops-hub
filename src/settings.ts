import type { ConsoleKey, Lane } from "./auth";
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
  /** v3.13: a work-lane device may answer owner questions on work jobs. */
  device_answer_work: boolean;
  /** v3.13: a work-lane device may approve or reject the work jobs it created. */
  device_self_approve_work: boolean;
  /** v3.27: the share (0..100 %) of the account's weekly Claude usage that counted project jobs may use. */
  project_usage_cap_pct: number;
  /** v3.31: the work lane's project usage cap; `project_usage_cap_pct` stays the personal lane's. */
  project_usage_cap_pct_work: number;
  /** v3.38: a hub-lane device may answer owner questions on hub jobs. */
  device_answer_hub: boolean;
  /** v3.38: a hub-lane device may approve or reject the hub jobs it created. */
  device_self_approve_hub: boolean;
  /** v3.38: the hub lane's project usage cap. */
  project_usage_cap_pct_hub: number;
  /** v3.45: the D1 rows the hub may read per UTC day (a daily share of the Workers Paid allowance, 25 billion rows a month). */
  d1_daily_read_limit: number;
  /** v3.45: the share (50..100 %) of d1_daily_read_limit at which the tick pauses its non-essential loops. */
  d1_guard_pct: number;
  /** v3.97: Taskmaster runs per lane and UTC day; 0 turns it off. */
  taskmaster_daily: number;
  /** v3.120: when each console writes its daily status report; null turns it off. */
  report_times: Record<ConsoleKey, string | null>;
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
  device_answer_work: false,
  device_self_approve_work: false,
  project_usage_cap_pct: 50,
  project_usage_cap_pct_work: 50,
  device_answer_hub: false,
  device_self_approve_hub: false,
  project_usage_cap_pct_hub: 50,
  d1_daily_read_limit: 500_000_000,
  d1_guard_pct: 80,
  taskmaster_daily: 24,
  report_times: { personal: "08:00", work: "08:00", hub: "08:00", concierge: "08:00" },
};

/** v3.13: the device permission setting names of each lane (the v3.11 names stay the personal ones). */
export const LANE_PERMISSION_KEYS = {
  personal: { answer_owner: "device_answer_personal", self_approve: "device_self_approve" },
  work: { answer_owner: "device_answer_work", self_approve: "device_self_approve_work" },
  hub: { answer_owner: "device_answer_hub", self_approve: "device_self_approve_hub" },
} as const satisfies Record<Lane, Record<string, keyof Settings>>;

/** The switch `perm` of `lane`: its setting name and whether it is on. */
export function lanePermission(s: Settings, lane: Lane, perm: "answer_owner" | "self_approve"): { key: string; on: boolean } {
  const key = LANE_PERMISSION_KEYS[lane][perm];
  return { key, on: s[key] === true };
}

/** v3.13: what a device of `lane` reads: everything except the other lanes' permission switches. */
export function laneView(s: Settings, lane: Lane): Partial<Settings> {
  const other = Object.entries(LANE_PERMISSION_KEYS).flatMap(([l, keys]) => (l === lane ? [] : Object.values(keys))) as string[];
  return Object.fromEntries(Object.entries(s).filter(([k]) => !other.includes(k)));
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function hhmm(v: unknown, name: string): string {
  if (typeof v !== "string" || !HHMM.test(v)) throw badBody(`${name} must be HH:MM (24 h)`);
  return v;
}

/** A console's daily report time: HH:MM, or null for off. */
export const reportTime = (v: unknown, name: string): string | null => (v === null ? null : hhmm(v, name));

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
  for (const k of ["device_answer_personal", "device_self_approve", "device_answer_work", "device_self_approve_work", "device_answer_hub", "device_self_approve_hub"] as const) {
    if (!(k in b)) continue;
    if (typeof b[k] !== "boolean") throw badBody(`${k} must be true or false`);
    out[k] = b[k];
  }
  for (const k of ["project_usage_cap_pct", "project_usage_cap_pct_work", "project_usage_cap_pct_hub"] as const) {
    if (!(k in b)) continue;
    const n = int(b[k], k);
    if (n > 100) throw badBody(`${k} must be at most 100`);
    out[k] = n;
  }
  if ("d1_daily_read_limit" in b) out.d1_daily_read_limit = int(b.d1_daily_read_limit, "d1_daily_read_limit", 1);
  if ("d1_guard_pct" in b) {
    const n = int(b.d1_guard_pct, "d1_guard_pct", 50);
    if (n > 100) throw badBody("d1_guard_pct must be at most 100");
    out.d1_guard_pct = n;
  }
  if ("taskmaster_daily" in b) {
    const n = int(b.taskmaster_daily, "taskmaster_daily");
    if (n > 200) throw badBody("taskmaster_daily must be at most 200");
    out.taskmaster_daily = n;
  }
  if ("report_times" in b) {
    const t = b.report_times;
    if (!t || typeof t !== "object" || Array.isArray(t)) throw badBody("report_times must be {personal, work, hub, concierge}");
    const o = t as Record<string, unknown>;
    onlyKeys(o, Object.keys(DEFAULT_SETTINGS.report_times));
    const at = (k: ConsoleKey) => reportTime(o[k], `report_times.${k}`);
    out.report_times = { personal: at("personal"), work: at("work"), hub: at("hub"), concierge: at("concierge") };
  }
  return out;
}

export async function loadSettings(db: D1Database): Promise<Settings> {
  const row = await db.prepare("SELECT value FROM kv WHERE key = 'settings'").first<{ value: string }>();
  return { ...DEFAULT_SETTINGS, ...(row ? (JSON.parse(row.value) as Partial<Settings>) : {}) };
}
