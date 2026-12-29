/** Contract v3.118: whether AI-managed mode is ready to become the main one, and the default mode of new projects. */
import { isOwner } from "../auth";
import { eventDirect } from "../events";
import { HttpError, json } from "../http";
import { DEFAULT_MODE_KEY, loadDefaultMode, PROJECT_MODES } from "../project-mode";
import { readiness } from "../readiness";
import { jsonBody, type Ctx, type Route } from "../router";
import { iso } from "../time";
import { bool, oneOf, onlyKeys } from "../validate";
import { forbidden } from "./jobs/shared";

async function getManagedMode(c: Ctx): Promise<Response> {
  return json({ default_mode: await loadDefaultMode(c.env.DB), ...(await readiness(c.env.DB, c.now)) });
}

/** The default is not in Settings, because any person or service token may PUT those: only the owner may change this one. */
async function putManagedMode(c: Ctx): Promise<Response> {
  if (!isOwner(c.caller) || c.caller.console) throw forbidden("only the owner changes the default mode of new projects");
  const b = jsonBody(c);
  onlyKeys(b, ["default_mode", "confirm_not_ready"]);
  const to = oneOf(b.default_mode, "default_mode", PROJECT_MODES);
  const confirmed = b.confirm_not_ready === undefined ? false : bool(b.confirm_not_ready, "confirm_not_ready");
  const db = c.env.DB;
  const from = await loadDefaultMode(db);
  const now = await readiness(db, c.now);
  if (to !== from) {
    const early = to === "managed" && !now.ready;
    if (early && !confirmed) throw new HttpError(409, "not_ready", "not every condition for AI-managed mode is met; confirm_not_ready switches anyway");
    await db.batch([
      db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(DEFAULT_MODE_KEY, to),
      eventDirect(db, "settings", { at: iso(c.now), actor: c.caller.actor, type: "settings.default_project_mode" }, { from, to, confirmed_not_ready: early }),
    ]);
  }
  return json({ default_mode: to, ...now });
}

export const managedModeRoutes: Route[] = [
  { method: "GET", pattern: /^\/managed-mode$/, bases: ["person"], handler: getManagedMode },
  { method: "PUT", pattern: /^\/managed-mode$/, bases: ["person"], handler: putManagedMode },
];
