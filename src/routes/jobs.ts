import type { Route } from "../router";
import { closed } from "./jobs/closed";
import { create, get } from "./jobs/create";
import { history } from "./jobs/history";
import { approveInfra, grafanaUsage, putInfraReview } from "./jobs/infra";
import { laneQueue, list } from "./jobs/list";
import { addProof, listProofs } from "./jobs/proofs";
import { allowMerge, approve, cancel, closeUnmet, reject, reopen, retry, setAfterMerge, setDrive, submit } from "./jobs/lifecycle";
import { claim, complete, progress, qualify, raiseMode, renew, report } from "./jobs/queue";
import { ask, answer } from "./jobs/questions";
import { reschedule } from "./jobs/schedule";

export const jobRoutes: Route[] = [
  { method: "POST", pattern: /^\/jobs$/, bases: ["device", "person"], handler: create },
  { method: "GET", pattern: /^\/jobs$/, bases: ["device", "person"], handler: list },
  { method: "GET", pattern: /^\/lanes\/(personal|work|hub)\/queue$/, bases: ["device", "person"], handler: laneQueue },
  { method: "GET", pattern: /^\/jobs\/history$/, bases: ["device", "person"], handler: history },
  { method: "GET", pattern: /^\/jobs\/closed$/, bases: ["device", "person"], handler: closed },
  { method: "GET", pattern: /^\/jobs\/([^/]+)$/, bases: ["device", "person"], handler: get },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/submit$/, bases: ["device", "person"], handler: submit },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/approve$/, bases: ["device", "person"], handler: approve },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/reject$/, bases: ["device", "person"], handler: reject },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/cancel$/, bases: ["device", "person"], handler: cancel },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/retry$/, bases: ["device", "person"], handler: retry },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/reopen$/, bases: ["device"], handler: reopen },
  { method: "PATCH", pattern: /^\/jobs\/([^/]+)\/schedule$/, bases: ["device", "person"], handler: reschedule },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/drive$/, bases: ["person"], handler: setDrive },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/allow-merge$/, bases: ["person"], handler: allowMerge },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/after-merge$/, bases: ["device", "person"], handler: setAfterMerge },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/close-unmet$/, bases: ["device", "person"], handler: closeUnmet },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/infra-approve$/, bases: ["device", "person"], handler: approveInfra },
  { method: "GET", pattern: /^\/infra\/grafana-usage$/, bases: ["device", "person"], handler: grafanaUsage },
  { method: "PUT", pattern: /^\/jobs\/([^/]+)\/infra-review$/, bases: ["device"], handler: putInfraReview },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/proofs$/, bases: ["device", "person"], handler: addProof },
  { method: "GET", pattern: /^\/jobs\/([^/]+)\/proofs$/, bases: ["device", "person"], handler: listProofs },
  { method: "POST", pattern: /^\/queue\/claim$/, bases: ["device"], handler: claim },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/renew$/, bases: ["device"], handler: renew },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/ask$/, bases: ["device"], handler: ask },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/report$/, bases: ["device"], handler: report },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/complete$/, bases: ["device"], handler: complete },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/qualify$/, bases: ["device"], handler: qualify },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/progress$/, bases: ["device"], handler: progress },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/mode$/, bases: ["device"], handler: raiseMode },
  { method: "POST", pattern: /^\/questions\/([^/]+)\/answer$/, bases: ["device", "person"], handler: answer },
];
