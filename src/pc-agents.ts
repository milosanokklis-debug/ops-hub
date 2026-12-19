/** Contract v3.73: PC timer agents (ops-pc-agents canvas, email, scholarships): settings, schedule, pause. Never a secret. */
import { HttpError } from "./http";

export const PC_AGENTS = ["canvas", "email", "scholarships"] as const;
export type PcAgent = (typeof PC_AGENTS)[number];
export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

export interface Schedule { days: string[]; times: string[] }
export interface AgentBody { settings: Record<string, unknown>; schedule: Schedule; paused: boolean }

type Field =
  | { kind: "list"; max?: number; item?: RegExp; https?: boolean }
  | { kind: "text"; max: number }
  | { kind: "int"; min: number; max: number }
  | { kind: "https" };

const NO_CONTROL = /^[^\u0000-\u001f\u007f]+$/;
const list = (item: RegExp = NO_CONTROL): Field => ({ kind: "list", item });
const notes: Field = { kind: "text", max: 4000 };
const links: Field = { kind: "list", max: 20, https: true };

const SCHEMAS: Record<PcAgent, Record<string, Field>> = {
  email: {
    senders_include: list(/^[A-Za-z0-9._%+@-]+$/),
    senders_exclude: list(/^[A-Za-z0-9._%+@-]+$/),
    labels: list(),
    subject_keywords: list(),
    keywords: list(),
    importance_rule: { kind: "text", max: 8000 },
    lookback_days: { kind: "int", min: 1, max: 30 },
    max_threads: { kind: "int", min: 10, max: 2000 },
    reply_window_days: { kind: "int", min: 1, max: 90 },
    context_notes: notes,
    context_links: links,
  },
  scholarships: {
    criteria: { kind: "text", max: 8000 },
    keywords: list(),
    sites_include: list(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/),
    sites_exclude: list(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/),
    min_award_usd: { kind: "int", min: 0, max: 1_000_000 },
    context_notes: notes,
    context_links: links,
  },
  canvas: {
    canvas_url: { kind: "https" },
    context_notes: notes,
  },
};

const SECRET_KEY = /token|password|secret|cookie|refresh|api_?key/i;
/** Credential shapes anywhere, links included: known token prefixes, a PEM block, a JWT. */
const SECRET_PREFIX = /\bya29\.|\bgh[pousr]_|\bgithub_pat_|\bglpat-|\bGOCSPX-|(?<![\w/])1\/\/0|\bAIza[\w-]{30}|\bsk-|\bxox[a-z]?-|-----BEGIN|\beyJ[\w-]+\.[\w-]+\.[\w-]+/;
/** Outside links: a 32+ run of hex or base64 with a digit, or of base64/base64url (+ / = - _) with a digit and both cases. */
const SECRET_RUN = /(?=[A-Za-z0-9+=]*\d)[A-Za-z0-9+=]{32,}|(?=[\w+/=-]*\d)(?=[\w+/=-]*[a-z])(?=[\w+/=-]*[A-Z])[\w+/=-]{32,}/;
const LINK = /\bhttps?:\/\/\S+/g;

const looksSecret = (v: string, link: boolean) => SECRET_PREFIX.test(v) || (!link && SECRET_RUN.test(v.replace(LINK, " ")));

const refuse = (field: string, why: string) => new HttpError(422, "bad_body", `${field} ${why}`, field);

/** A secret-looking value is refused by its field name only: the value never reaches the error. */
export function text(v: unknown, field: string, max: number, empty: boolean, link = false): string {
  if (typeof v !== "string" || (!empty && v.length === 0)) throw refuse(field, "must be a non-empty string");
  if (v.length > max) throw refuse(field, `is longer than ${max} characters`);
  if (looksSecret(v, link)) throw refuse(field, "looks like a credential; logins belong on the Connections tab, never in settings");
  return v;
}

function https(v: unknown, field: string): string {
  const s = text(v, field, 200, false, true);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw refuse(field, "must be an https link");
  }
  if (u.protocol !== "https:" || u.username || u.password) throw refuse(field, "must be an https link");
  return s;
}

function checkField(f: Field, v: unknown, field: string): unknown {
  switch (f.kind) {
    case "text":
      return text(v, field, f.max, true);
    case "https":
      return https(v, field);
    case "int":
      if (typeof v !== "number" || !Number.isInteger(v) || v < f.min || v > f.max) throw refuse(field, `must be a whole number from ${f.min} to ${f.max}`);
      return v;
    case "list": {
      const max = f.max ?? 50;
      if (!Array.isArray(v) || v.length > max) throw refuse(field, `must be a list of at most ${max} items`);
      return v.map((x, i) => {
        const name = `${field}[${i}]`;
        if (f.https) return https(x, name);
        const s = text(x, name, 200, false);
        if (f.item && !f.item.test(s)) throw refuse(name, "has characters it may not hold");
        return s;
      });
    }
  }
}

export function validateSettings(agent: PcAgent, v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw refuse("settings", "must be an object");
  const o = v as Record<string, unknown>;
  const schema = SCHEMAS[agent];
  for (const k of Object.keys(o)) {
    if (SECRET_KEY.test(k)) throw refuse(`settings.${k}`, "is named like a secret; logins belong on the Connections tab, never in settings");
    if (!(k in schema)) throw refuse(`settings.${k}`, "is not a setting of this agent");
  }
  const out: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(schema)) {
    if (!(k in o)) throw refuse(`settings.${k}`, "is missing");
    out[k] = checkField(f, o[k], `settings.${k}`);
  }
  return out;
}

export function validateSchedule(v: unknown): Schedule {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw refuse("schedule", "must be an object {days, times}");
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "days" && k !== "times") throw refuse(`schedule.${k}`, "is not a schedule field");
  const rawDays = o.days;
  if (!Array.isArray(rawDays) || rawDays.length > 7) throw refuse("schedule.days", "must be a list of at most 7 days (empty = every day)");
  const days = rawDays.map((d, i) => {
    if (!(DAYS as readonly unknown[]).includes(d) || rawDays.indexOf(d) !== i) throw refuse(`schedule.days[${i}]`, `must be one of ${DAYS.join(", ")}, each once`);
    return d as string;
  });
  const rawTimes = o.times;
  if (!Array.isArray(rawTimes) || rawTimes.length < 1 || rawTimes.length > 6) throw refuse("schedule.times", "must be a list of 1 to 6 times");
  const times = rawTimes.map((t, i) => {
    if (typeof t !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t) || rawTimes.indexOf(t) !== i) throw refuse(`schedule.times[${i}]`, "must be HH:MM (24 h), each once");
    return t;
  });
  return { days, times };
}

export function isPcAgent(v: unknown): v is PcAgent {
  return (PC_AGENTS as readonly unknown[]).includes(v);
}

/** The settings, schedule and paused flag of one version, checked as a PUT or a seed is. */
export function validateAgentBody(agent: unknown, settings: unknown, schedule: unknown, paused: unknown): AgentBody {
  if (!isPcAgent(agent)) throw refuse("agent", `must be one of ${PC_AGENTS.join(", ")}`);
  const s = validateSettings(agent, settings);
  const sc = validateSchedule(schedule);
  if (typeof paused !== "boolean") throw refuse("paused", "must be true or false");
  return { settings: s, schedule: sc, paused };
}
