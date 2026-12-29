/** Contract v3.118: whether AI-managed mode is ready to become the main one, and the default mode of new projects. */
import { json } from "../http";
import { readiness } from "../readiness";
import type { Ctx, Route } from "../router";

async function getManagedMode(c: Ctx): Promise<Response> {
  return json({ default_mode: "classic", ...(await readiness(c.env.DB, c.now)) });
}

export const managedModeRoutes: Route[] = [
  { method: "GET", pattern: /^\/managed-mode$/, bases: ["person"], handler: getManagedMode },
];
