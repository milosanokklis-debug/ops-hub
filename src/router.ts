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

const find = (routes: Route[], base: Base, method: string, path: string) =>
  routes.find((r) => r.method === method && r.bases.includes(base) && r.pattern.test(path));

/** The route for method+path under a base, with its decoded path params; null when there is none. */
export function match(routes: Route[], base: Base, method: string, path: string): { route: Route; params: string[] } | null {
  const route = find(routes, base, method, path);
  if (!route) return null;
  try {
    return { route, params: route.pattern.exec(path)!.slice(1).map(decodeURIComponent) };
  } catch {
    throw new HttpError(404, "not_found", "bad path encoding");
  }
}

/** The D1 usage key of method+path: `route:GET /d/v1/jobs/:id` (the route's pattern, never the raw path), or
 * `route:other` when no route matches. */
export function routeKey(routes: Route[], base: Base, method: string, path: string): string {
  const r = find(routes, base, method, path);
  if (!r) return "route:other";
  const pattern = r.pattern.source.replace(/^\^|\$$/g, "").replace(/\([^)]*\)/g, ":id").replace(/\\\//g, "/");
  return `route:${method} ${base === "device" ? "/d/v1" : "/v1"}${pattern}`;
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
