/**
 * Contract v3.16: the lane console's job board. Each route needs the device signature plus a live turn token, then
 * runs the matching job route as the console (actor console:<lane>, the turn's lane, no device id). Every route
 * with a job id checks the lane first, so another lane's job is 403 wrong_lane before anything runs.
 */
import { HttpError, json, notFound } from "../http";
import { requestedReport } from "../reports";
import type { Ctx, Route } from "../router";
import { onlyKeys } from "../validate";
import { setBoard, setPriority } from "./boards";
import { readLane } from "./lane-query";
import { wrongLane } from "./tasks";
import { create, get } from "./jobs/create";
import { list } from "./jobs/list";
import { addSchedule, createProject, listProjects, listSchedules, patchSchedule, stopSchedule, turnNote, turnProject } from "./projects";
import { allowMerge, approve, cancel, closeUnmet, reject, retry, setAfterMerge, setDrive, submit } from "./jobs/lifecycle";
import { answer } from "./jobs/questions";
import { approveInfra } from "./jobs/infra";
import { reschedule } from "./jobs/schedule";
import { jobHead, ownerTurnOnly } from "./jobs/shared";
import { setReportTime } from "./settings";
import { clear as clearFlag, set as setFlag } from "./flags";
import { liveTurn } from "./console-turn";

type Handler = (c: Ctx) => Promise<Response>;

export async function asConsole(c: Ctx): Promise<Ctx> {
  const t = await liveTurn(c);
  // A turn the owner asked to stop may still append and finish, but no longer acts on the job board.
  if (t.state === "stopping") throw new HttpError(409, "bad_state", "the console turn is stopping");
  return { ...c, caller: { kind: "device", actor: `console:${t.lane}`, lane: c.caller.lane, console: true, turnKind: t.turn_kind, projectId: t.project_id } };
}

/** v3.76: a project console's turn acts only on its own project; other projects and loose jobs are 403 wrong_project. */
export function inProject(c: Ctx, projectId: string | null): void {
  if (c.caller.projectId && projectId !== c.caller.projectId) throw new HttpError(403, "wrong_project", "this console acts only on its own project");
}

/** A console route on job params[0]: lane and project checked (404 unknown, 403 other lane or project), then the job route runs. */
const onJob = (h: Handler): Handler => async (c) => {
  const cc = await asConsole(c);
  inProject(cc, (await jobHead(cc, cc.params[0])).project_id);
  return h(cc);
};

const anyJob = (h: Handler): Handler => async (c) => h(await asConsole(c));

/** A console route that acts outside any project: a project console's turn is 403 wrong_project. */
const laneOnly = (h: Handler): Handler => async (c) => {
  const cc = await asConsole(c);
  inProject(cc, null);
  return h(cc);
};

/** A console route on project params[0], checked against a project console's project. */
const onProject = (h: Handler): Handler => async (c) => {
  const cc = await asConsole(c);
  inProject(cc, cc.params[0]);
  return h(cc);
};

/** The answer to question params[1] of job params[0], by a console caller. */
export async function answerOnJob(cc: Ctx): Promise<Response> {
  const [id, qid] = cc.params;
  inProject(cc, (await jobHead(cc, id)).project_id);
  const q = await cc.env.DB.prepare("SELECT q.job_id, j.lane FROM questions q JOIN jobs j ON j.id = q.job_id WHERE q.id = ?").bind(qid)
    .first<{ job_id: string; lane: string }>();
  if (!q) throw notFound("no such question");
  if (q.lane !== cc.caller.lane) throw wrongLane();
  if (q.job_id !== id) throw notFound("the question is not one of this job's");
  return answer({ ...cc, params: [qid] });
}

/** v3.120: the status report of the console's own lane. */
const report: Handler = async (c) => {
  onlyKeys(Object.fromEntries(c.url.searchParams), ["lane"]);
  const lane = readLane(c)!;
  return json(await requestedReport(c.env.DB, lane, lane, c.now));
};

const reportTime: Handler = (c) => {
  ownerTurnOnly(c, "sets the time of the daily report");
  return setReportTime(c, c.caller.lane!);
};

export const consoleJobRoutes: Route[] = [
  { method: "GET", pattern: /^\/console\/report$/, bases: ["device"], handler: laneOnly(report) },
  { method: "POST", pattern: /^\/console\/report-time$/, bases: ["device"], handler: laneOnly(reportTime) },
  { method: "GET", pattern: /^\/console\/jobs$/, bases: ["device"], handler: anyJob(list) },
  { method: "POST", pattern: /^\/console\/jobs$/, bases: ["device"], handler: anyJob(create) },
  { method: "GET", pattern: /^\/console\/jobs\/([^/]+)$/, bases: ["device"], handler: onJob(get) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/submit$/, bases: ["device"], handler: onJob(submit) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/approve$/, bases: ["device"], handler: onJob(approve) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/reject$/, bases: ["device"], handler: onJob(reject) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/drive$/, bases: ["device"], handler: onJob(setDrive) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/priority$/, bases: ["device"], handler: onJob(setPriority) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/board$/, bases: ["device"], handler: laneOnly(setBoard) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/allow-merge$/, bases: ["device"], handler: onJob(allowMerge) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/after-merge$/, bases: ["device"], handler: onJob(setAfterMerge) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/close-unmet$/, bases: ["device"], handler: onJob(closeUnmet) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/infra-approve$/, bases: ["device"], handler: onJob(approveInfra) },
  { method: "PATCH", pattern: /^\/console\/jobs\/([^/]+)\/schedule$/, bases: ["device"], handler: onJob(reschedule) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/cancel$/, bases: ["device"], handler: onJob(cancel) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/retry$/, bases: ["device"], handler: onJob(retry) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/flags$/, bases: ["device"], handler: onJob(setFlag) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/flags\/([^/]+)\/clear$/, bases: ["device"], handler: onJob(clearFlag) },
  { method: "POST", pattern: /^\/console\/jobs\/([^/]+)\/questions\/([^/]+)\/answer$/, bases: ["device"], handler: anyJob(answerOnJob) },
  { method: "GET", pattern: /^\/console\/project$/, bases: ["device"], handler: anyJob(turnProject) },
  { method: "POST", pattern: /^\/console\/project\/changes$/, bases: ["device"], handler: anyJob(turnNote) },
  { method: "GET", pattern: /^\/console\/projects$/, bases: ["device"], handler: anyJob(listProjects) },
  { method: "POST", pattern: /^\/console\/projects$/, bases: ["device"], handler: laneOnly(createProject) },
  { method: "POST", pattern: /^\/console\/projects\/([^/]+)\/schedules$/, bases: ["device"], handler: onProject(addSchedule) },
  { method: "GET", pattern: /^\/console\/projects\/([^/]+)\/schedules$/, bases: ["device"], handler: onProject(listSchedules) },
  { method: "PATCH", pattern: /^\/console\/projects\/([^/]+)\/schedules\/([^/]+)$/, bases: ["device"], handler: onProject(patchSchedule) },
  { method: "DELETE", pattern: /^\/console\/projects\/([^/]+)\/schedules\/([^/]+)$/, bases: ["device"], handler: onProject(stopSchedule) },
];
