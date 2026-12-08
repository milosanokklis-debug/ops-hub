/**
 * Contract v3.58: the work lane's infra estimate (the Qualifier's, on qualify), QA Kevin's final infra review, the
 * owner's cost approval and the combined Grafana usage of the work lane. The hub stores and checks shapes; opsctl
 * decides what blocks a merge.
 */
import { eventFor, newToken } from "../../events";
import { HttpError, json } from "../../http";
import { jsonBody, type Ctx } from "../../router";
import { amount, badBody, bool, oneOf, onlyKeys, PR_URL, reqStr, str } from "../../validate";
import { activity, auditRow, badState, forbidden, jobHead, JOB_DATA, meta, oneJob, ownerTurnOnly } from "./shared";

export const INFRA_NUMBERS = ["cost_usd_month", "grafana_queries_day", "grafana_active_series", "grafana_logs_gb_month", "grafana_traces_gb_month", "storage_mb_month", "latency_ms_p95"] as const;
const BASIS_KEYS = ["cost", "grafana", "storage", "latency"] as const;
const GRAFANA_KEYS = ["active_series", "logs_gb_month", "traces_gb_month"] as const;
/** The states from qualifying on in which the owner may approve the cost. */
const APPROVE_STATES = ["qualifying", "needs_answers", "awaiting_approval", "approved", "building", "review"];

function obj(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badBody(`${name} must be an object`);
  return v as Record<string, unknown>;
}

function amounts<K extends string>(v: unknown, name: string, keys: readonly K[]): Record<K, number> {
  const o = obj(v, name);
  onlyKeys(o, [...keys]);
  return Object.fromEntries(keys.map((k) => [k, amount(o[k], `${name}.${k}`)])) as Record<K, number>;
}

function basis(v: unknown, name: string): Record<string, string> {
  const o = obj(v, name);
  onlyKeys(o, [...BASIS_KEYS]);
  return Object.fromEntries(BASIS_KEYS.map((k) => {
    const s = reqStr(o[k], `${name}.${k}`, 300);
    if (/[\r\n]/.test(s)) throw badBody(`${name}.${k} must be one line`);
    return [k, s];
  }));
}

const others = (v: unknown) => (v === undefined ? {} : { grafana_others: amounts(v, "grafana_others", GRAFANA_KEYS) });

/** The infra_estimate of a qualify body, without approval (the hub keeps the owner's, see qualify). */
export function infraEstimateBody(v: unknown) {
  const e = obj(v, "infra_estimate");
  onlyKeys(e, [...INFRA_NUMBERS, "basis", "caps", "grafana_others"]);
  const caps = obj(e.caps, "infra_estimate.caps");
  onlyKeys(caps, ["cost_usd_month", "grafana_free", "grafana_baseline"]);
  return {
    ...amounts(Object.fromEntries(INFRA_NUMBERS.map((k) => [k, e[k]])), "infra_estimate", INFRA_NUMBERS),
    basis: basis(e.basis, "infra_estimate.basis"),
    caps: {
      cost_usd_month: amount(caps.cost_usd_month, "infra_estimate.caps.cost_usd_month"),
      grafana_free: amounts(caps.grafana_free, "infra_estimate.caps.grafana_free", GRAFANA_KEYS),
      grafana_baseline: amounts(caps.grafana_baseline, "infra_estimate.caps.grafana_baseline", GRAFANA_KEYS),
    },
    ...others(e.grafana_others),
  };
}

/**
 * The SET of infra_estimate on qualify, given the new estimate's JSON (or null): an owner approval on the old
 * estimate stays when the new cost is not higher.
 */
export const keepApproval = (e: string | null) => ({
  set: `infra_estimate = CASE WHEN ? IS NULL THEN NULL ELSE json_set(?, '$.approval',
    CASE WHEN json_extract(infra_estimate, '$.approval') IS NOT NULL
      AND json_extract(?, '$.cost_usd_month') <= json_extract(infra_estimate, '$.cost_usd_month')
    THEN json(json_extract(infra_estimate, '$.approval')) ELSE NULL END) END`,
  binds: [e, e, e],
});

type Review = { final: Record<string, number>; approval: unknown };

/** PUT /jobs/:id/infra-review: a lane device (QA Kevin, or BigBossSteven adding a task approval) of a building or review job. */
export async function putInfraReview(c: Ctx): Promise<Response> {
  if (c.caller.console) throw forbidden("the console does not record an infra review");
  const b = jsonBody(c);
  onlyKeys(b, ["reviewer", "sha", "pr", "final", "basis", "agree", "verdict", "approval", "grafana_others"]);
  const sha = reqStr(b.sha, "sha", 64);
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw badBody("sha must be a full commit sha");
  const pr = reqStr(b.pr, "pr", 300);
  if (!PR_URL.test(pr)) throw badBody("pr must be https://github.com/owner/name/pull/N");
  const id = c.params[0];
  await jobHead(c, id);
  const db = c.env.DB;
  const row = (await db.prepare("SELECT prompt, handoff, infra_review FROM jobs WHERE id = ?").bind(id).first<{ prompt: string; handoff: string | null; infra_review: string | null }>())!;
  const m = meta(c, "job.infra_review");
  const review = {
    reviewer: reqStr(b.reviewer, "reviewer", 100),
    sha,
    pr,
    final: amounts(b.final, "final", INFRA_NUMBERS),
    basis: basis(b.basis, "basis"),
    agree: bool(b.agree, "agree"),
    verdict: oneOf(b.verdict, "verdict", ["PASS", "FAIL"] as const),
    ...others(b.grafana_others),
    approval: null as unknown,
  };
  if (b.approval !== undefined && b.approval !== null) {
    const a = obj(b.approval, "approval");
    onlyKeys(a, ["source", "quote"]);
    oneOf(a.source, "approval.source", ["task"] as const);
    const quote = reqStr(a.quote, "approval.quote", 1000);
    if (quote.length < 10) throw badBody("approval.quote must be at least 10 characters");
    if (!row.prompt.includes(quote) && !(row.handoff ?? "").includes(quote)) throw badBody("approval.quote is not in the job's prompt or handoff");
    review.approval = { by: m.actor, source: "task", quote, at: m.at };
  } else if (row.infra_review) {
    const old = JSON.parse(row.infra_review) as Review;
    if (old.approval && INFRA_NUMBERS.every((k) => review.final[k] <= old.final[k])) review.approval = old.approval;
  }
  const token = newToken();
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET infra_review = ?, updated_at = ?, wtoken = ?, last_activity_at = COALESCE(?, last_activity_at)
       WHERE id = ? AND flow = 'v3' AND lane = 'work' AND state IN ('building', 'review') AND infra_review IS ? RETURNING id`,
    ).bind(JSON.stringify(review), m.at, token, activity(c), id, row.infra_review),
    eventFor(db, "jobs", token, m, JOB_DATA),
    auditRow(db, c, `infra review by ${review.reviewer} at ${sha.slice(0, 12)}: agree=${review.agree ? "yes" : "no"} verdict=${review.verdict}${review.approval ? " (approval kept or added)" : ""}`, "jobs", token),
  ]);
  if (upd.results.length === 0) throw badState("only a work-lane job in building or review takes an infra review (or it changed meanwhile: try again)");
  return json(await oneJob(db, id));
}

/**
 * POST /jobs/:id/infra-approve: the owner (a person, or the console in an owner turn) approves the job's added cost,
 * from qualifying on: on the estimate before Kevin's review exists, on the review after. Grafana is never approved:
 * opsctl checks the free plan whatever this says.
 */
export async function approveInfra(c: Ctx): Promise<Response> {
  if (c.caller.kind === "device" && !c.caller.console) throw forbidden("only the owner approves a job's infra cost");
  ownerTurnOnly(c, "approves a job's infra cost");
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = str(b.note, "note", { optional: true, max: 2000 }) ?? null;
  const id = c.params[0];
  await jobHead(c, id);
  const db = c.env.DB;
  const token = newToken();
  const m = meta(c, "job.infra_approved");
  const approval = JSON.stringify({ by: m.actor, source: "owner", at: m.at });
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET
         infra_estimate = CASE WHEN infra_review IS NULL THEN json_set(infra_estimate, '$.approval', json(?1)) ELSE infra_estimate END,
         infra_review = CASE WHEN infra_review IS NULL THEN NULL ELSE json_set(infra_review, '$.approval', json(?1)) END,
         updated_at = ?2, wtoken = ?3
       WHERE id = ?4 AND flow = 'v3' AND infra_estimate IS NOT NULL AND state IN (SELECT value FROM json_each(?5)) RETURNING id`,
    ).bind(approval, m.at, token, id, JSON.stringify(APPROVE_STATES)),
    eventFor(db, "jobs", token, m, JOB_DATA),
    auditRow(db, c, `infra cost approved by ${m.actor}${note ? `: ${note}` : ""}`, "jobs", token),
  ]);
  if (upd.results.length === 0) throw new HttpError(409, "bad_state", "only a job with an infra estimate, from qualifying until done, takes a cost approval");
  return json(await oneJob(db, id));
}

const usageOf = (k: (typeof GRAFANA_KEYS)[number]) =>
  `COALESCE(SUM(COALESCE(json_extract(infra_review, '$.final.grafana_${k}'), json_extract(infra_estimate, '$.grafana_${k}'))), 0) AS ${k}`;

/**
 * GET /infra/grafana-usage?exclude=<job id>: the Grafana free-plan metrics summed over the work lane's jobs with an
 * infra estimate that are not cancelled (Kevin's final numbers when present, else the estimate), and how many jobs.
 * Reads one row per such job, through jobs_infra.
 */
export async function grafanaUsage(c: Ctx): Promise<Response> {
  const exclude = str(c.url.searchParams.get("exclude") ?? undefined, "exclude", { optional: true, max: 100 }) ?? null;
  const r = await c.env.DB.prepare(
    `SELECT ${GRAFANA_KEYS.map(usageOf).join(", ")}, COUNT(*) AS jobs FROM jobs
     WHERE lane = 'work' AND infra_estimate IS NOT NULL AND NOT (state = 'failed' AND note LIKE 'cancelled%') AND id IS NOT ?`,
  ).bind(exclude).first();
  return json(r);
}
