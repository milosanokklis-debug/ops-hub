/** Contract v3.108: what a managed project's manager may do without asking the owner. */
import { badBody, oneOf, onlyKeys, reqStr } from "./validate";

/** What each action has when a list does not name it; opsctl/limits.py holds the same table. */
export const LIMIT_DEFAULTS = {
  money: "ask", delete_data: "ask", secrets: "ask", publish: "ask", goal: "ask", other_lane: "ask",
  answer: "allow", approve: "allow", priority: "allow", retry: "allow", restart: "allow", new_job: "allow", sections: "allow", doc: "allow", search_limit: "allow", clear_flag: "allow",
} as const;
/** SQL on `projects`: jobs are approved without the owner; false only for a managed project whose list says ask. */
export const APPROVES_ITSELF = "NOT (mode = 'managed' AND json_extract(limits, '$.rules.approve') IS 'ask')";
/** SQL on `projects`: its jobs may be approved without the owner: AUTO drive, or a managed project that was started or has limits. */
export const SELF_APPROVING = "(drive = 'auto' OR (mode = 'managed' AND (state <> 'planning' OR limits IS NOT NULL)))";
const MAX_NOTES = 10;
const MAX_NOTE = 200;

type LimitKey = keyof typeof LIMIT_DEFAULTS;
export interface LimitsList { rules: Partial<Record<LimitKey, "allow" | "ask">>; notes: string[] }
export interface Limits extends LimitsList { version: number }

const object = (v: unknown, name: string) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badBody(`${name} must be an object`);
  return v as Record<string, unknown>;
};

export function limitsBody(v: unknown): LimitsList {
  const b = object(v, "limits");
  onlyKeys(b, ["rules", "notes"]);
  if (b.rules === undefined && b.notes === undefined) throw badBody("limits needs rules or notes");
  const rules = b.rules === undefined ? {} : object(b.rules, "limits.rules");
  onlyKeys(rules, Object.keys(LIMIT_DEFAULTS));
  for (const [k, value] of Object.entries(rules)) oneOf(value, `limits.rules.${k}`, ["allow", "ask"]);
  const notes = b.notes === undefined ? [] : b.notes;
  if (!Array.isArray(notes) || notes.length > MAX_NOTES) throw badBody(`limits.notes must be an array of at most ${MAX_NOTES} texts`);
  return {
    rules,
    notes: notes.map((n, i) => {
      const note = reqStr(n, `limits.notes[${i}]`, MAX_NOTE).trim();
      if (!note) throw badBody(`limits.notes[${i}] must not be blank`);
      return note;
    }),
  };
}

/** The stored list that follows `stored` (the project's limits column). */
export const nextLimits = (stored: string | null, list: LimitsList): Limits => ({ version: (stored ? (JSON.parse(stored) as Limits).version : 0) + 1, ...list });
