import { iso } from "../time";
import { HttpError, json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { oneOf, onlyKeys, reqStr } from "../validate";
import { nextAsk } from "./branch-repairs";
import { badState, clearFlag, FLAG_KINDS, forbidden, jobHead, oneJob, setFlag } from "./jobs/shared";

/** Contract v3.6: flags on v3 jobs. Lane rules come from jobHead; a flag write is not job activity (v3.7). */
async function v3Job(c: Ctx, id: string) {
  const cur = await jobHead(c, id);
  if (cur.flow !== "v3") throw badState("flags are for v3 jobs");
  return cur;
}

/** v3.98: a done job takes no flag, but a project's plan job is done once the project starts and still calls the owner. v3.109: so does the project
 *  manager of a standing board, whose jobs may all be done; opsctl's update pass still needs the refusal of its own HELPMEE. */
const callsOwner = (j: { project_id: string | null; project_role: string | null }, kind: string, reason: string) =>
  kind === "helpmee" && (j.project_role === "plan" || (!j.project_id && /^PM( limit)?: /.test(reason)));
const jobDone = () => new HttpError(409, "job_done", "nobody acts on a flag of a done job; reopen the job first");

/**
 * v3.85: SQL over a job_flags row: a job event after the flag's flag.set event carries a state other than the job's
 * state at its last event before that flag.set (every job.* event records the state after it).
 */
const STALE = `EXISTS (SELECT 1 FROM events e WHERE e.subject_id = job_flags.job_id AND e.type LIKE 'job.%'
  AND e.id > (SELECT MAX(s.id) FROM events s WHERE s.subject_id = job_flags.id AND s.type = 'flag.set')
  AND json_extract(e.data, '$.state') <> (SELECT json_extract(p.data, '$.state') FROM events p WHERE p.subject_id = job_flags.job_id AND p.type LIKE 'job.%'
    AND p.id < (SELECT MAX(s.id) FROM events s WHERE s.subject_id = job_flags.id AND s.type = 'flag.set') ORDER BY p.id DESC LIMIT 1))`;

export async function set(c: Ctx): Promise<Response> {
  const [id] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["kind", "reason"]);
  const kind = oneOf(b.kind, "kind", FLAG_KINDS);
  const reason = reqStr(b.reason, "reason", 2000);
  const job = await v3Job(c, id);
  const onDone = callsOwner(job, kind, reason);
  if (job.state === "done" && !onDone) throw jobDone();
  const [ins] = await c.env.DB.batch(setFlag(c.env.DB, id, kind, reason, { at: iso(c.now), actor: c.caller.actor, type: "flag.set" }, "EXISTS (SELECT 1 FROM jobs WHERE id = ? AND (state != 'done' OR ?))", [id, onDone ? 1 : 0]));
  if (ins.meta.changes === 0 && !onDone && (await jobHead(c, id)).state === "done") throw jobDone();
  return json(await oneJob(c.env.DB, id));
}

export async function clear(c: Ctx): Promise<Response> {
  const [id, k] = c.params;
  onlyKeys(jsonBody(c), []);
  const kind = oneOf(k, "kind", FLAG_KINDS);
  await v3Job(c, id);
  const guarded = kind === "helpmee" && !!c.caller.deviceId;
  const db = c.env.DB;
  const m = { at: iso(c.now), actor: c.caller.actor, type: "flag.cleared" };
  const over = kind === "helpmee" ? await db.prepare("SELECT reason FROM job_flags WHERE job_id = ? AND kind = 'helpmee' AND cleared_at IS NULL").bind(id).first<string>("reason") : null;
  const [upd] = await db.batch([...clearFlag(db, id, kind, m, guarded ? STALE : "1"), ...(over === null ? [] : await nextAsk(db, id, m, over))]);
  if (guarded && upd.meta.changes === 0) throw forbidden("only a person clears helpmee unless a later job state change made it stale");
  return json(await oneJob(db, id));
}

export const flagRoutes: Route[] = [
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/flags$/, bases: ["device", "person"], handler: set },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/flags\/([^/]+)\/clear$/, bases: ["device", "person"], handler: clear },
];
