import type { Lane } from "../../auth";
import { QUEUE_ORDER } from "../../boards";
import { iso } from "../../time";
import { assertHubRepos } from "../../hub-repos";
import { eventFor, newToken } from "../../events";
import { HttpError, json } from "../../http";
import { jsonBody, type Ctx } from "../../router";
import { badBody, bool, int, oneOf, onlyKeys, PR_URL, prUrls, relatedRepos, repoList, repoName, reqStr, str } from "../../validate";
import { usagePaused } from "../settings";
import { infraEstimateBody, keepApproval } from "./infra";
import { AFTER_MERGE_CLEAR, AFTER_MERGE_OPEN, AFTER_MERGE_PROVEN, afterMergeKeys, AGENTS, AGENT_SQL, badState, MODES, closeQuestions, deviceId, JOB_DATA, jobHead, jobPrs, LEASE_MS, leaseLost, leaseOp, MAX_ATTEMPTS, mergedPrs, meta, noUnreadChat, oneJob, PLAN_UNREAD, prUrlsParam, recordPrs, RUNNING, STAGES } from "./shared";

/** The predicate of the jobs_waiting index (migration 0084), spelled out: https://www.sqlite.org/partialindex.html#queries_using_partial_indexes */
const WAITING = "j.state IN ('ready', 'qualifying', 'approved')";

export async function claim(c: Ctx): Promise<Response> {
  // The v1 claim ignored its body; only an object with a stage picks a v3 stage (v3.3).
  let b: unknown = null;
  try { b = c.body ? JSON.parse(c.body) : null; } catch { /* v1: the body is ignored */ }
  const o = b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  const stage = o.stage === undefined ? null : oneOf(o.stage, "stage", STAGES);
  if (o.exclude_projects !== undefined && typeof o.exclude_projects !== "boolean") throw badBody("exclude_projects must be true or false");
  const agent = o.agent === undefined ? null : oneOf(o.agent, "agent", AGENTS);
  const excluded = JSON.stringify(o.exclude_repos === undefined ? [] : repoList(o.exclude_repos, 60, 0).map((r) => r.toLowerCase()));
  const db = c.env.DB;
  // v2.6: coding jobs pause while the lane is near its usage limit.
  if (await usagePaused(db, c.caller.lane!, c.now)) return new Response(null, { status: 204 });
  const token = newToken();
  // v3.3: no stage is the v1 claim (ready jobs only); qualifying keeps its state; approved moves to building.
  // A held qualifying job has a holder. A v1 ready claim keeps one-job-per-repo-and-path. An approved claim
  // (hub-parallel-builds) skips only a job whose branch another running job on the same repo uses; the per-repo cap
  // is the device's. v3.42: the audit stage takes an approved audit job (auditor set) into building.
  const from = stage === "audit" ? "approved" : stage ?? "ready";
  const to = stage === "qualifying" ? "qualifying" : stage === "approved" || stage === "audit" ? "building" : "claimed";
  const pick = stage === "qualifying"
    ? "j.state = 'qualifying' AND j.claimed_by IS NULL"
    : stage === "audit"
      ? "j.state = 'approved' AND j.auditor IS NOT NULL"
      : stage === "approved"
        ? `j.state = 'approved' AND (j.repo <> '' OR (j.agent = 'local-builder' AND j.project_id IN (SELECT id FROM projects WHERE kind = 'workspace'))) AND j.agent IN ${AGENT_SQL} AND j.tier IN ('opus', 'sonnet') AND j.mode IN ('light', 'critical') AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.repo = j.repo AND r.branch = j.branch AND r.state IN ${RUNNING})`
        : `j.state = 'ready' AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.repo = j.repo AND r.path = j.path AND r.state IN ${RUNNING})`;
  // v3.31: a lane over its project usage cap skips counted project jobs; change jobs stay claimable.
  const skip = o.exclude_projects === true ? " AND (j.project_role IS NULL OR j.project_role NOT IN ('plan', 'section'))" : "";
  const repos = `(?9 = '[]' OR NOT EXISTS (SELECT 1 FROM json_each(json_insert(CASE WHEN json_valid(j.related_repos) THEN j.related_repos ELSE '[]' END, '$[#]', j.repo)) x WHERE lower(x.value) IN (SELECT value FROM json_each(?9))))`;
  const [upd] = await db.batch([
    // One statement: SQLite runs it atomically and D1 serialises writes, so two devices never get the same job.
    db.prepare(
      `UPDATE jobs SET state = ?6, claimed_by = ?1, lease_expires_at = ?2, updated_at = ?3, wtoken = ?4, last_activity_at = ?3,
         chat_device_id = CASE WHEN ?6 = 'qualifying' THEN ?1 END
       WHERE id = (SELECT id FROM jobs j WHERE j.lane = ?5 AND ${WAITING} AND ${repos} AND ${pick}${skip} AND (?8 IS NULL OR j.agent = ?8) ORDER BY ${QUEUE_ORDER} LIMIT 1)
         AND state = ?7
       RETURNING id`,
    ).bind(deviceId(c.caller), iso(c.now + LEASE_MS), iso(c.now), token, c.caller.lane, to, from, agent, excluded),
    eventFor(db, "jobs", token, meta(c, "job.claimed"), JOB_DATA),
  ]);
  const got = (upd.results as { id: string }[])[0];
  if (!got) return new Response(null, { status: 204 });
  return json(await oneJob(db, got.id));
}

export const renew = (c: Ctx) => leaseOp(c, "job.renewed", () => ({ set: "lease_expires_at = ?", binds: [iso(c.now + LEASE_MS)] }));

export function report(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note", "state", "pr_url", "pr_urls"]);
  const note = reqStr(b.note, "note", 10_000);
  // v2: report may set pr_url, so a job in review can be matched when its PR merges.
  const pr = str(b.pr_url, "pr_url", { optional: true, nullable: true, max: 2000 });
  const state = b.state === undefined ? null : oneOf(b.state, "state", ["running", "review"] as const);
  const prSet = "pr_url = CASE WHEN ? THEN ? ELSE pr_url END";
  const prBinds = [pr !== undefined ? 1 : 0, pr ?? null];
  const fresh = iso(c.now + LEASE_MS);
  const prs = (token: string) => recordPrs(c.env.DB, c.params[0], token, iso(c.now), [pr, ...(Array.isArray(b.pr_urls) ? b.pr_urls : [])]);
  return leaseOp(c, "job.reported", (cur) => {
    if (cur.flow === "v3") {
      // v3.3: running means building; only a building or review job changes state by report.
      const to = state === "running" ? "building" : state;
      if (to && cur.state !== "building" && cur.state !== "review") throw badState(`a ${cur.state} job cannot report a state`);
      const urls = prUrlsParam(b, cur.flow);
      return {
        set: ["note = ?", prSet, "state = COALESCE(?, state)", "lease_expires_at = CASE WHEN state = 'review' AND ? = 'building' THEN ? ELSE lease_expires_at END", ...(urls ? [urls.set] : [])].join(", "),
        binds: [note, ...prBinds, to, to, fresh, ...(urls?.binds ?? [])],
        extra: prs,
      };
    }
    prUrlsParam(b, cur.flow);
    // A job with an open question stays in questions (an answer moves it on). Leaving review starts a fresh lease,
    // since the timer does not watch review jobs. SET reads the old row values.
    const sets = [
      "note = ?",
      prSet,
      "state = CASE WHEN ? IS NOT NULL AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = jobs.id AND answer IS NULL) THEN ? ELSE state END",
      "lease_expires_at = CASE WHEN state = 'review' AND ? = 'running' THEN ? ELSE lease_expires_at END",
    ];
    return { set: sets.join(", "), binds: [note, ...prBinds, state, state, state, fresh], extra: prs };
  });
}

/** v3.102: the holder of a local job ends it as not achieved, once BigBossSteven approved that; one approval ends one run. */
async function notAchieved(c: Ctx, b: Record<string, unknown>): Promise<Response> {
  onlyKeys(b, ["result", "note", "question_id"]);
  const reason = reqStr(b.note, "note", 10_000);
  const qid = reqStr(b.question_id, "question_id", 100);
  const [id] = c.params;
  const approved = await c.env.DB.prepare(
    `SELECT 1 FROM questions q WHERE q.id = ? AND q.job_id = ? AND q.audience = 'steven' AND q.text GLOB 'NOT ACHIEVED:*' AND q.answer GLOB 'APPROVED*'
       AND NOT EXISTS (SELECT 1 FROM events e WHERE e.subject_id = q.job_id AND e.type = 'job.not_achieved' AND e.at >= q.asked_at)`,
  ).bind(qid, id).first();
  return leaseOp(c, "job.not_achieved", (cur) => {
    if (cur.agent !== "local-builder" || cur.state !== "building" || cur.claimed_by !== deviceId(c.caller)) {
      throw badState("only the holder of a building local-builder job ends it as not achieved");
    }
    if (!approved) throw new HttpError(409, "not_approved", "question_id must name this job's NOT ACHIEVED: question to BigBossSteven, answered APPROVED and not used for an earlier not_achieved end");
    return {
      set: "state = 'failed', note = ?, closed_at = ?, claimed_by = NULL, lease_expires_at = NULL",
      binds: [`not achieved: ${reason}`, iso(c.now)],
      extra: (token) => closeQuestions(c.env.DB, token, meta(c, "question.closed")),
    };
  });
}

export async function complete(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  if (b.result === "not_achieved") return notAchieved(c, b);
  onlyKeys(b, ["result", "pr_url", "pr_urls", "merged_prs", "note"]);
  const result = oneOf(b.result, "result", ["done", "failed"] as const);
  const pr = str(b.pr_url, "pr_url", { optional: true, nullable: true, max: 2000 });
  const note = str(b.note, "note", { optional: true, nullable: true, max: 10_000 });
  // The PRs the holder saw merged on GitHub: their webhook may be late, or not set up for the repo.
  const merged = b.merged_prs === undefined ? [] : prUrls(b.merged_prs, "merged_prs");
  const named = [pr, ...(b.pr_urls === undefined ? [] : prUrls(b.pr_urls)), ...merged];
  const prBinds = [JSON.stringify(merged), JSON.stringify(named.filter((u) => u && PR_URL.test(u)))];
  const prs = jobPrs("?", "?");
  const clear = merged.length ? AFTER_MERGE_PROVEN : AFTER_MERGE_CLEAR;
  const op = leaseOp(c, result === "done" ? "job.done" : "job.failed", (cur) => {
    // Fields not given keep their value.
    const sets = ["pr_url = CASE WHEN ? THEN ? ELSE pr_url END", "note = CASE WHEN ? THEN ? ELSE note END", "lease_expires_at = NULL"];
    const binds: unknown[] = [pr !== undefined ? 1 : 0, pr ?? null, note !== undefined ? 1 : 0, note ?? null];
    const urls = prUrlsParam(b, cur.flow);
    if (urls) { sets.push(urls.set); binds.push(...urls.binds); }
    // A Qualifier cannot finish a job: building needs the owner's approval (v3.3).
    if (result === "done" && cur.flow === "v3" && cur.state === "qualifying") throw badState("a qualifying job is qualified, not completed");
    if (result === "done") { sets.push("state = 'done'", "closed_at = ?"); binds.push(iso(c.now)); }
    else {
      // v1 retries from ready; v3 retries its stage (v3.3).
      const retry = cur.flow !== "v3" ? "ready" : cur.state === "qualifying" ? "qualifying" : "approved";
      sets.push("attempts = attempts + 1", "state = CASE WHEN attempts + 1 >= ? THEN 'dead' ELSE ? END", "closed_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE closed_at END", "claimed_by = NULL");
      binds.push(MAX_ATTEMPTS, retry, MAX_ATTEMPTS, iso(c.now));
    }
    return {
      set: sets.join(", "),
      binds,
      ...(result === "done" && cur.flow === "v3" ? { guard: `(SELECT p.total < 2 OR p.open = '[]' FROM (${prs}) p) AND ${clear}`, guardBinds: prBinds } : {}),
      extra: (token) => [
        ...closeQuestions(c.env.DB, token, meta(c, "question.closed")),
        ...recordPrs(c.env.DB, c.params[0], token, iso(c.now), named),
        mergedPrs(c.env.DB, c.params[0], token, iso(c.now), merged),
      ],
    };
  });
  return op.catch(async (e) => {
    if (result !== "done" || !(e instanceof HttpError && e.error === "lease_lost")) throw e;
    const held = await c.env.DB.prepare(
      `SELECT (SELECT CASE WHEN p.total < 2 THEN '[]' ELSE p.open END FROM (${prs}) p) AS open,
         CASE WHEN ${clear} THEN '[]' ELSE ${AFTER_MERGE_OPEN} END AS items FROM jobs
       WHERE id = ? AND flow = 'v3' AND claimed_by = ? AND (state = 'review' OR (state IN ${RUNNING} AND lease_expires_at > ?))`,
    ).bind(...prBinds, c.params[0], deviceId(c.caller), iso(c.now)).first<{ open: string; items: string }>();
    const open = held ? (JSON.parse(held.open) as string[]) : [];
    if (open.length) throw new HttpError(409, "prs_open", `the job is not done: ${open.join(", ")} not merged; merge each one, or drop it with a reason`);
    const items = held ? (JSON.parse(held.items) as string[]) : [];
    if (items.length) throw new HttpError(409, "after_merge_open", `the job is not done: no passing proof yet for the after-merge items ${items.join(", ")}; prove each one, then complete the job again`);
    throw e;
  });
}

export async function qualify(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["handoff", "brief", "agent", "tier", "mode", "reasoning", "repo", "related_repos", "estimate", "infra_estimate", "after_merge"]);
  const handoff = reqStr(b.handoff, "handoff", 100_000);
  const brief = reqStr(b.brief, "brief", 2000);
  const agent = oneOf(b.agent, "agent", AGENTS);
  const tier = oneOf(b.tier, "tier", ["opus", "sonnet"] as const);
  // Until the Qualifier sends a mode, a missing one is light (what builders run as today); an unknown one is refused.
  const mode = b.mode === undefined ? "light" : oneOf(b.mode, "mode", MODES);
  const reasoning = reqStr(b.reasoning, "reasoning", 500);
  if (/[\r\n]/.test(reasoning)) throw badBody("reasoning must be one line");
  // v3.32: optional, so an older controller still qualifies; stored as JSON text, null when not given.
  const estimate = b.estimate === undefined ? null : JSON.stringify(estimateBody(b.estimate));
  // v3.64: optional on every lane (opsctl requires it on the work lane); stored as JSON text, null when not given.
  const infra = keepApproval(b.infra_estimate === undefined ? null : JSON.stringify(infraEstimateBody(b.infra_estimate)));
  const afterMerge = b.after_merge === undefined ? [] : afterMergeKeys(b.after_merge, "after_merge");
  if (afterMerge.length && agent === "local-builder") throw badBody("a local-builder job has no merge: after_merge must be empty");
  // v3.4: never while an owner question is open (lane and existence are checked first).
  const head = await jobHead(c, c.params[0]);
  if (head.requested_agent && head.requested_agent !== agent) throw new HttpError(422, "agent_mismatch", `the owner requested agent ${head.requested_agent}; qualify with it`);
  // The qualifier may name the other repos the job touches; they cannot include the job's own repo.
  // v3.51: it sets the main repo of a job created without one ("" stored); a repo once set never changes.
  const given = b.repo === undefined ? null : repoName(b.repo, "repo");
  let repo: string | null = null;
  let related: string | null = null;
  if (given !== null || b.related_repos !== undefined) {
    const row = (await c.env.DB.prepare("SELECT lane, repo, (SELECT kind FROM projects WHERE id = jobs.project_id) AS kind FROM jobs WHERE id = ?")
      .bind(c.params[0]).first<{ lane: Lane; repo: string; kind: string | null }>())!;
    if (row.kind === "workspace") throw badBody("a workspace job has no repo");
    if (given !== null && row.repo && row.repo.toLowerCase() !== given.toLowerCase()) throw badState("the job's main repo is set; name other repos in related_repos");
    if (!row.repo) repo = given;
    const main = repo ?? row.repo;
    if (!main) throw badBody("related_repos needs a repo");
    const list = b.related_repos === undefined ? null : relatedRepos(b.related_repos, main);
    await assertHubRepos(c.env.DB, row.lane, [...(repo ? [repo] : []), ...(list ?? [])]);
    related = list && JSON.stringify(list);
  }
  const open = await c.env.DB.prepare("SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'owner' LIMIT 1").bind(c.params[0]).first();
  if (open) throw badState("an owner question is still open");
  await noUnreadChat(c.env.DB, c.params[0]);
  return leaseOp(c, "job.qualified", (cur) => {
    if (cur.flow !== "v3" || cur.state !== "qualifying") throw badState(`a ${cur.state} job cannot be qualified`);
    return {
      guard: `NOT ${PLAN_UNREAD}`,
      set: `queue_restarted = CASE WHEN handoff IS NULL THEN 0 ELSE queue_restarted END, handoff = ?, handoff_at = ?, brief = ?, agent = ?, tier = ?, mode = ?, reasoning = ?, repo = COALESCE(?, repo), related_repos = COALESCE(?, related_repos), estimate = ?, after_merge = ?, ${infra.set}, state = 'awaiting_approval', lease_expires_at = NULL, claimed_by = NULL`,
      binds: [handoff, iso(c.now), brief, agent, tier, mode, reasoning, repo, related, estimate, JSON.stringify(afterMerge), ...infra.binds],
    };
  });
}

const BUCKETS = ["S", "M", "L", "XL"] as const;

/** v3.32: {bucket, reason (one line), basis_job_ids (0..10 ids), low_confidence}; v3.35: optional min_minutes + max_minutes. */
export function estimateBody(v: unknown) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badBody("estimate must be an object");
  const e = v as Record<string, unknown>;
  onlyKeys(e, ["bucket", "reason", "basis_job_ids", "low_confidence", "min_minutes", "max_minutes"]);
  const reason = reqStr(e.reason, "estimate.reason", 300);
  if (/[\r\n]/.test(reason)) throw badBody("estimate.reason must be one line");
  const ids = e.basis_job_ids;
  if (!Array.isArray(ids) || ids.length > 10) throw badBody("estimate.basis_job_ids must be an array of at most 10 job ids");
  if ((e.min_minutes === undefined) !== (e.max_minutes === undefined)) throw badBody("estimate.min_minutes and estimate.max_minutes go together");
  const range = e.min_minutes === undefined ? {} : { min_minutes: minutes(e.min_minutes, "estimate.min_minutes"), max_minutes: minutes(e.max_minutes, "estimate.max_minutes") };
  if (range.min_minutes !== undefined && range.min_minutes > range.max_minutes!) throw badBody("estimate.min_minutes must be <= estimate.max_minutes");
  return {
    bucket: oneOf(e.bucket, "estimate.bucket", BUCKETS),
    reason,
    basis_job_ids: ids.map((id) => reqStr(id, "estimate.basis_job_ids", 100)),
    low_confidence: bool(e.low_confidence, "estimate.low_confidence"),
    ...range,
  };
}

function minutes(v: unknown, name: string): number {
  const n = int(v, name, 1);
  if (n > 2880) throw badBody(`${name} must be at most 2880`);
  return n;
}

export async function progress(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["text", "issue_url", "pr_url", "pr_urls", "step", "of", "session_ref", "branch"]);
  const text = reqStr(b.text, "text", 10_000);
  const opt = (k: string, max: number) => (str(b[k], k, { optional: true, max }) ?? null) as string | null;
  const issue = opt("issue_url", 2000);
  const pr = opt("pr_url", 2000);
  const session = opt("session_ref", 500);
  const branch = opt("branch", 500);
  const num = (k: string) => {
    if (b[k] === undefined) return null;
    const n = int(b[k], k, 1);
    if (n > 10_000) throw badBody(`${k} must be at most 10000`);
    return n;
  };
  const step = num("step");
  const of = num("of");
  if (step !== null && of !== null && step > of) throw badBody("step must be <= of");
  const [id] = c.params;
  const db = c.env.DB;
  // v3.8: an append-only entry; pr_url, session_ref and branch also go on the job so a fresh session can resume.
  // v3.14: the holder may also append to its done job (say, the update after a merge); that changes nothing else.
  const entry = (token: string) =>
    db.prepare(
      `INSERT INTO job_progress (id, job_id, at, actor, text, issue_url, pr_url, step, of)
       SELECT ?, id, ?, ?, ?, ?, ?, ?, ? FROM jobs WHERE id = ? AND wtoken = ?`,
    ).bind(crypto.randomUUID(), iso(c.now), c.caller.actor, text, issue, pr, step, of, id, token);
  const held = () => leaseOp(c, "job.progress", (cur) => {
    if (cur.flow !== "v3") throw badState("the progress log is for v3 jobs");
    const urls = prUrlsParam(b, cur.flow);
    if (cur.state === "done") return { set: "state = state", binds: [], extra: (token) => [entry(token)] };
    const prs = [pr, ...(urls ? (JSON.parse(urls.binds[0] as string) as string[]) : [])];
    return {
      set: "pr_url = COALESCE(?, pr_url), session_ref = COALESCE(?, session_ref), branch = COALESCE(?, branch)" + (urls ? `, ${urls.set}` : ""),
      binds: [pr, session, branch, ...(urls?.binds ?? [])],
      extra: (token) => [entry(token), ...recordPrs(db, id, token, iso(c.now), prs)],
    };
  }, true);
  try {
    return await held();
  } catch (e) {
    const note = Object.keys(b).every((k) => k === "text" || k === "issue_url");
    if (!note || !(e instanceof HttpError && e.error === "lease_lost")) throw e;
  }
  // v3.94: a lane device (leaseOp checked the lane) may note a flagged job nobody holds; only wtoken changes.
  const token = newToken();
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET wtoken = ? WHERE id = ?
         AND NOT (state IN ('claimed', 'questions', 'running', 'qualifying', 'building') AND COALESCE(lease_expires_at, '') > ?)
         AND EXISTS (SELECT 1 FROM job_flags WHERE job_id = jobs.id AND kind IN ('stalled', 'devops') AND cleared_at IS NULL)
       RETURNING id`,
    ).bind(token, id, iso(c.now)),
    eventFor(db, "jobs", token, meta(c, "job.progress"), JOB_DATA),
    entry(token),
  ]);
  if (upd.results.length === 0) throw leaseLost();
  return json(await oneJob(db, id));
}

/** The holder raises its job's mode to critical (never lowers it); the reason goes in the progress log. */
export async function raiseMode(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["mode", "reason"]);
  const mode = oneOf(b.mode, "mode", MODES);
  const reason = reqStr(b.reason, "reason", 2000);
  const [id] = c.params;
  await jobHead(c, id);
  const row = await c.env.DB.prepare("SELECT mode FROM jobs WHERE id = ?").bind(id).first<{ mode: string | null }>();
  if (mode !== "critical" || row?.mode === "critical") throw badState("a job's mode can only be raised to critical, never lowered");
  return leaseOp(c, "job.mode", (cur) => {
    if (cur.flow !== "v3" || cur.state !== "building") throw badState(`the mode of a ${cur.state} job cannot be raised`);
    return {
      set: "mode = 'critical'",
      guard: "mode IS NOT 'critical'",
      binds: [],
      extra: (token) => [
        c.env.DB.prepare(
          "INSERT INTO job_progress (id, job_id, at, actor, text) SELECT ?, id, ?, ?, ? FROM jobs WHERE id = ? AND wtoken = ?",
        ).bind(crypto.randomUUID(), iso(c.now), c.caller.actor, `mode raised to critical: ${reason}`, id, token),
      ],
    };
  });
}
