import type { Caller } from "./auth";
import { HttpError } from "./http";

export type Base = "device" | "person";

export interface Ctx {
  env: Env;
  caller: Caller;
  /** Request body as text (already used to check the signature). */
  body: string;
  url: URL;
  params: string[];
  /** Hub clock, ms since epoch. */
  now: number;
  /** Runs background work after the response (replan POSTs). */
  waitUntil: (p: Promise<unknown>) => void;
}

export interface Route {
  method: string;
  pattern: RegExp;
  bases: Base[];
  handler: (c: Ctx) => Promise<Response>;
}

/** The route for method+path under a base, with its decoded path params; null when there is none. */
export function match(routes: Route[], base: Base, method: string, path: string): { route: Route; params: string[] } | null {
  for (const route of routes) {
    if (route.method !== method || !route.bases.includes(base)) continue;
    const m = route.pattern.exec(path);
    if (m) {
      try {
        return { route, params: m.slice(1).map(decodeURIComponent) };
      } catch {
        throw new HttpError(404, "not_found", "bad path encoding");
      }
    }
  }
  return null;
}

/** Parses a JSON object body or throws 422. */
export function jsonBody(c: Ctx): Record<string, unknown> {
  let v: unknown;
  try {
    v = c.body ? JSON.parse(c.body) : {};
  } catch {
    throw new HttpError(422, "bad_body", "body is not valid JSON");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(422, "bad_body", "body must be a JSON object");
  return v as Record<string, unknown>;
}
