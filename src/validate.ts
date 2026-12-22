import { HttpError } from "./http";

export const badBody = (detail: string) => new HttpError(422, "bad_body", detail);

export const LANES = ["personal", "work", "hub"] as const;
/** v3.92: the console keys: every lane plus the Concierge. */
export const CONSOLE_KEYS = [...LANES, "concierge"] as const;

export function str(v: unknown, name: string, o: { optional?: boolean; nullable?: boolean; max?: number } = {}): string | null | undefined {
  if (v === undefined && o.optional) return undefined;
  if (v === null && o.nullable) return null;
  if (typeof v !== "string" || v.length === 0) throw badBody(`${name} must be a non-empty string`);
  if (v.length > (o.max ?? 10_000)) throw badBody(`${name} is too long`);
  return v;
}

/** An absolute http or https URL (at most `max` chars), or null when null or absent. */
export function httpUrl(v: unknown, name: string, max: number): string | null {
  const s = str(v, name, { nullable: true, optional: true, max });
  if (s == null) return null;
  const protocol = URL.parse(s)?.protocol;
  if (protocol !== "http:" && protocol !== "https:") throw badBody(`${name} must be an absolute http or https URL`);
  return s;
}

export function reqStr(v: unknown, name: string, max?: number): string {
  return str(v, name, { max }) as string;
}

export function oneOf<T extends string>(v: unknown, name: string, allowed: readonly T[]): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) throw badBody(`${name} must be one of ${allowed.join(", ")}`);
  return v as T;
}

/** ISO 8601 with a time and zone; returned normalised to UTC (…Z). */
export function isoTime(v: unknown, name: string): string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) || Number.isNaN(Date.parse(v)))
    throw badBody(`${name} must be an ISO 8601 time with a zone`);
  return new Date(v).toISOString();
}

export function int(v: unknown, name: string, min = 0): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > 2 ** 31) throw badBody(`${name} must be an integer >= ${min}`);
  return v;
}

export function bool(v: unknown, name: string): boolean {
  if (typeof v !== "boolean") throw badBody(`${name} must be true or false`);
  return v;
}

export function onlyKeys(o: Record<string, unknown>, allowed: string[]): void {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length) throw badBody(`unknown field(s): ${extra.join(", ")}`);
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * A GitHub repo as `owner/name`. A `https://github.com/owner/name(.git)(/)` URL is normalised to it.
 * A bare name (no owner) is rejected: the PC listener needs the owner to clone the repo.
 */
export function repoName(v: unknown, name: string): string {
  let s = reqStr(v, name, 500).trim();
  const m = /^https?:\/\/github\.com\/([^/?#]+)\/([^/?#]+?)(?:\.git)?\/?$/i.exec(s);
  if (m) s = `${m[1]}/${m[2]}`;
  const [owner, repo, ...rest] = s.split("/");
  if (rest.length || !owner || !repo || !OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === ".." || repo.endsWith(".git"))
    throw badBody(`${name} must be owner/name (or a https://github.com/owner/name URL), not "${s.slice(0, 100)}"`);
  return s;
}

/** `repos`: `min` (default 1) to `max` owner/name (see repoName), deduped case-insensitively. */
export function repoList(v: unknown, max: number, min = 1): string[] {
  if (!Array.isArray(v) || v.length < min || v.length > max) throw badBody(`repos must be an array of ${min} to ${max} owner/name`);
  const out: string[] = [];
  for (const item of v) {
    const r = repoName(item, "repos");
    if (!out.some((o) => o.toLowerCase() === r.toLowerCase())) out.push(r);
  }
  return out;
}

export const MAX_RELATED_REPOS = 5;
export const MAX_PR_URLS = 10;

/** Up to 5 other repos a job touches, each `owner/name` (see repoName), deduped, never the primary repo. */
export function relatedRepos(v: unknown, primary: string): string[] {
  if (!Array.isArray(v)) throw badBody("related_repos must be an array of owner/name");
  if (v.length > MAX_RELATED_REPOS) throw badBody(`related_repos has at most ${MAX_RELATED_REPOS} entries`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") throw badBody("related_repos entries must be strings");
    const r = repoName(item, "related_repos");
    if (r.toLowerCase() === primary.toLowerCase()) throw badBody("related_repos must not contain the primary repo");
    if (!out.some((o) => o.toLowerCase() === r.toLowerCase())) out.push(r);
  }
  return out;
}

export const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}\/pull\/\d{1,9}$/;

/** A list of GitHub PR urls (at most 10), deduped. */
export function prUrls(v: unknown, name = "pr_urls"): string[] {
  if (!Array.isArray(v)) throw badBody(`${name} must be an array of GitHub pull request urls`);
  if (v.length > MAX_PR_URLS) throw badBody(`${name} has at most ${MAX_PR_URLS} entries`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string" || !PR_URL.test(item)) throw badBody(`${name} entries must be https://github.com/owner/name/pull/N`);
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/** v3.64: a finite number from 0 to 1e9 (money, counts, sizes, milliseconds). */
export function amount(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1e9) throw badBody(`${name} must be a number from 0 to 1e9`);
  return v;
}
