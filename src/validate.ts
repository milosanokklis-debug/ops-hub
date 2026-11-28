import { HttpError } from "./http";

export const badBody = (detail: string) => new HttpError(422, "bad_body", detail);

export const LANES = ["personal", "work"] as const;

export function str(v: unknown, name: string, o: { optional?: boolean; nullable?: boolean; max?: number } = {}): string | null | undefined {
  if (v === undefined && o.optional) return undefined;
  if (v === null && o.nullable) return null;
  if (typeof v !== "string" || v.length === 0) throw badBody(`${name} must be a non-empty string`);
  if (v.length > (o.max ?? 10_000)) throw badBody(`${name} is too long`);
  return v;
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
