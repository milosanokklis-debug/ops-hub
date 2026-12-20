import { iso } from "../time";
import { json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { oneOf, onlyKeys, reqStr } from "../validate";
import { badState, clearFlag, FLAG_KINDS, forbidden, jobHead, oneJob, setFlag } from "./jobs/shared";

/** Contract v3.6: flags on v3 jobs. Lane rules come from jobHead; a flag write is not job activity (v3.7). */
async function v3Job(c: Ctx, id: string) {
  const cur = await jobHead(c, id);
  if (cur.flow !== "v3") throw badState("flags are for v3 jobs");
}

export async function set(c: Ctx): Promise<Response> {
  const [id] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["kind", "reason"]);
  const kind = oneOf(b.kind, "kind", FLAG_KINDS);
  const reason = reqStr(b.reason, "reason", 2000);
  await v3Job(c, id);
  await c.env.DB.batch(setFlag(c.env.DB, id, kind, reason, { at: iso(c.now), actor: c.caller.actor, type: "flag.set" }));
  return json(await oneJob(c.env.DB, id));
}

export async function clear(c: Ctx): Promise<Response> {
  const [id, k] = c.params;
  onlyKeys(jsonBody(c), []);
  const kind = oneOf(k, "kind", FLAG_KINDS);
  await v3Job(c, id);
  // Only the owner clears a HELPMEE.
  if (kind === "helpmee" && c.caller.deviceId) throw forbidden("only a person clears helpmee");
  await c.env.DB.batch(clearFlag(c.env.DB, id, kind, { at: iso(c.now), actor: c.caller.actor, type: "flag.cleared" }));
  return json(await oneJob(c.env.DB, id));
}

export const flagRoutes: Route[] = [
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/flags$/, bases: ["device", "person"], handler: set },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/flags\/([^/]+)\/clear$/, bases: ["device", "person"], handler: clear },
];
