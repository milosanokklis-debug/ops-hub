/** Contract v3.27: projects (routes). The logic shared with the tick lives in src/projects.ts. */
import { isOwner, type Lane } from "../auth";
import { DEFAULT_PRIORITY, MANAGER_JOBS_PER_DAY, priorityBody } from "../boards";
import { limitsBody, nextLimits, type Limits, type LimitsList } from "../limits";
import { loadSettings } from "../settings";
import { HHMM, iso, nextDaily, WEEKDAYS, type Weekday } from "../time";
import { assertHubRepos } from "../hub-repos";
import { eventFor, newToken } from "../events";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { loadDefaultMode, PROJECT_MODES, type ProjectMode } from "../project-mode";
import { findCycle, jobInsert, PROJECT_DATA, loadSections, logChange, sectionsQuery, projectStep, sectionStates, SECTION_STATES, type Change, type SectionRow, type SectionState } from "../projects";
import { badBody, int, LANES, oneOf, onlyKeys, relatedRepos, repoList, repoName, reqStr, str } from "../validate";
import { fastFixesQuery } from "./fast-fixes";
import { SUMMARY_COLS } from "./jobs/list";
import { estimateBody } from "./jobs/queue";
import { badState, closeQuestions, DRIVES, parsedOrNull, forbidden, JOB_COLS, JOB_DATA, meta, PROJECT_JOB_OPEN, withQuestions, type JobRow } from "./jobs/shared";
import { readLane } from "./lane-query";
import { wrongLane } from "./tasks";
import { openProjectConsole, projectConsoleStmt, view, type ConsoleRow } from "./console-shared";

const PROJECT_COLS = "id, lane, kind, title, proposal, doc, doc_version, drive, state, label, repos, idempotency_key, created_by, created_at, updated_at, verify_requested_at, verified_at, mode, goal, limits, limits_draft";
const PROJECT_STATES = ["planning", "active", "paused", "done", "archived"] as const;
/** v3.76: a coding project is planned in sections; a workspace has no repo and no plan, its console is its surface. */
const KINDS = ["coding", "workspace"] as const;
const MAX_REPOS = 10;
const MAX_SECTIONS = 50;
const SECTION_KEY = /^[a-z0-9-]{1,40}$/;
/** A section with a job, now or before, is locked: only its title and summary may change. */
const LOCKED = "(project_sections.job_id IS NOT NULL OR project_sections.tries > 0)";
/** The state changes a device may make (a person may make any). */
const DEVICE_MOVES = ["planning>active", "active>paused", "paused>active"];
const PROJECT_TOKEN = "EXISTS (SELECT 1 FROM projects WHERE wtoken = ?)";

interface ProjectRow { id: string; lane: Lane; kind: string; title: string; proposal: string; doc: string; doc_version: number; drive: string; state: string; label: string | null; repos: string; idempotency_key: string; created_by: string; created_at: string; updated_at: string; verify_requested_at: string | null; verified_at: string | null; mode: ProjectMode; goal: string | null; limits: string | null; limits_draft: string | null }

/** The project; 404 when unknown, 403 wrong_lane when a device of the other lane asks. */
async function head(c: Ctx, id: string): Promise<ProjectRow> {
  const p = await c.env.DB.prepare(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`).bind(id).first<ProjectRow>();
  if (!p) throw notFound("no such project");
  if (c.caller.lane && p.lane !== c.caller.lane) throw wrongLane();
  return p;
}

const sectionView = (s: SectionRow, state: SectionState) => ({
  key: s.key, position: s.position, title: s.title, summary: s.summary, repo: s.repo, related_repos: JSON.parse(s.related_repos) as string[],
  depends_on: JSON.parse(s.depends_on) as string[], priority: s.priority, tries: s.tries, skipped_at: s.skipped_at, start_requested_at: s.start_requested_at, created_at: s.created_at, updated_at: s.updated_at, state,
  job: s.job_id ? { id: s.job_id, state: s.job_state, title: s.job_title, pr_url: s.job_pr_url, pr_urls: JSON.parse(s.job_pr_urls ?? "[]") as string[] } : null,
});

/** GET /projects/:id: the project with its sections, jobs, change log and (v3.115) fast fixes. */
async function full(db: D1Database, p: ProjectRow) {
  const [{ results: sections }, { results: jobs }, { results: changes }, { results: use }, { results: fast_fixes }] = await db.batch([
    sectionsQuery(db, [p.id]),
    db.prepare(`SELECT ${SUMMARY_COLS}, project_role, last_activity_at, section_key, auto_retries FROM jobs WHERE project_id = ? ORDER BY created_at, id`).bind(p.id),
    db.prepare(
      "SELECT * FROM (SELECT seq, kind, section_key, job_id, text, actor, created_at FROM project_changes WHERE project_id = ? ORDER BY seq DESC LIMIT 500) ORDER BY seq",
    ).bind(p.id),
    db.prepare(
      `SELECT j.project_role = 'change' AS manual, COUNT(*) AS runs, TOTAL(r.cost_usd) AS cost_usd, TOTAL(r.input_tokens) AS input_tokens, TOTAL(r.output_tokens) AS output_tokens
     FROM agent_runs r JOIN jobs j ON j.id = r.job_id WHERE j.project_id = ? GROUP BY manual`,
    ).bind(p.id),
    fastFixesQuery(db, p.id),
  ]) as [D1Result<SectionRow>, D1Result<{ flags: string; estimate: unknown; project_role: string }>, D1Result, D1Result<{ manual: number; runs: number; cost_usd: number; input_tokens: number; output_tokens: number }>, D1Result];
  const states = sectionStates(sections);
  const usage = (manual: number) => {
    const { manual: _m, ...u } = use.find((x) => x.manual === manual) ?? { manual, runs: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0 };
    return u;
  };
  return {
    ...p, repos: JSON.parse(p.repos) as string[],
    limits: parsedOrNull(p.limits) as Limits | null, limits_draft: parsedOrNull(p.limits_draft) as LimitsList | null,
    sections: sections.map((s) => sectionView(s, states.get(s.key)!)),
    // v3.32: the planning job's estimate stands for the whole project (the latest planning job, if it was re-made).
    estimate: parsedOrNull(jobs.filter((j) => j.project_role === "plan").pop()?.estimate),
    jobs: jobs.map((j) => ({ ...j, flags: JSON.parse(j.flags) as string[], estimate: parsedOrNull(j.estimate) })),
    changes,
    fast_fixes,
    usage: usage(0),
    usage_manual: usage(1),
  };
}

/** POST /projects: a project in PLAN drive, with its planning job (PLAN, qualifying) in the same batch. */
export async function createProject(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["lane", "kind", "title", "proposal", "repos", "idempotency_key", "mode", "goal"]);
  const key = reqStr(b.idempotency_key, "idempotency_key", 500);
  if (key.startsWith("hub-improver:")) throw badBody("hub-improver: keys belong to POST /queue/:id/project");
  return insertProject(c, oneOf(b.lane, "lane", LANES), b, key);
}

/** v3.65: the device holding a running hub-improver audit job proposes its one hub project (key `hub-improver:<job id>`). */
async function proposeProject(c: Ctx): Promise<Response> {
  const [id] = c.params;
  const k = c.caller;
  const held = k.kind === "device" && !k.console && k.turnToken === undefined && await c.env.DB.prepare(
    "SELECT 1 FROM jobs WHERE id = ? AND auditor = 'hub-improver' AND lane = 'hub' AND state = 'building' AND claimed_by = ? AND lease_expires_at > ?",
  ).bind(id, k.deviceId, iso(c.now)).first();
  if (!held) throw forbidden("only the device running this hub-improver audit job proposes its project");
  const b = jsonBody(c);
  onlyKeys(b, ["title", "proposal", "repos", "idempotency_key"]);
  if (b.idempotency_key !== `hub-improver:${id}`) throw badBody(`idempotency_key must be hub-improver:${id}`);
  return insertProject(c, "hub", { ...b, mode: "classic" }, `hub-improver:${id}`);
}

const WORKSPACE_CLASSIC = "a workspace starts at once, so it cannot be managed";

export function goalBody(v: unknown): string {
  const goal = reqStr(v, "goal", 4000).trim();
  if (!goal) throw badBody("goal must not be blank");
  return goal;
}

/**
 * A project in PLAN drive and its planning job, idempotent on `key`; 201 when new, 200 with the stored one. v3.76: a
 * workspace has no repos and no planning job; it is active at once with its console open.
 */
async function insertProject(c: Ctx, lane: Lane, b: Record<string, unknown>, key: string): Promise<Response> {
  const kind = b.kind === undefined ? "coding" : oneOf(b.kind, "kind", KINDS);
  const title = reqStr(b.title, "title", 1000);
  const proposal = reqStr(b.proposal, "proposal", 100_000);
  const repos = b.repos === undefined ? [] : repoList(b.repos, MAX_REPOS, 0);
  if (kind === "workspace" && repos.length) throw badBody("a workspace has no repos");
  const named = b.mode === undefined ? undefined : oneOf(b.mode, "mode", PROJECT_MODES);
  if (kind === "workspace" && named === "managed") throw badBody(WORKSPACE_CLASSIC);
  const goal = b.goal === undefined ? null : goalBody(b.goal);
  if (c.caller.lane && lane !== c.caller.lane) throw wrongLane();
  await assertHubRepos(c.env.DB, lane, repos);
  const db = c.env.DB;
  // v3.118: only a coding project whose creator names no mode follows the owner's default.
  const mode = named ?? (kind === "workspace" ? "classic" : await loadDefaultMode(db));
  const id = crypto.randomUUID();
  const token = newToken();
  const m = meta(c, "project.created");
  const res = await db.batch([
    db.prepare(
      `INSERT INTO projects (id, lane, kind, state, title, proposal, repos, idempotency_key, created_by, created_at, updated_at, wtoken, mode, goal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(id, lane, kind, kind === "workspace" ? "active" : "planning", title, proposal, JSON.stringify(repos), key, m.actor, m.at, m.at, token, mode, goal),
    eventFor(db, "projects", token, m, PROJECT_DATA),
    ...(kind === "workspace" ? [
      logChange(db, "projects", token, { kind: "scope", text: "workspace created" }, m.actor, m.at),
      openProjectConsole(db, lane, id, title, m.at, "EXISTS (SELECT 1 FROM projects WHERE wtoken = ?)", [token]),
    ] : [
      logChange(db, "projects", token, { kind: "plan", text: "project created" }, m.actor, m.at),
      ...jobInsert(db, {
      id: crypto.randomUUID(), lane, repo: repos[0] ?? "", related: repos.slice(1, 6), title: `Plan project: ${title}`, prompt: `${proposal}\n\nProject: ${id}`,
      key: `project:${id}:plan`, drive: "plan", projectId: id, role: "plan", sectionKey: null, actor: m.actor, at: m.at, token: newToken(),
      }, "EXISTS (SELECT 1 FROM projects WHERE wtoken = ?)", [token]),
    ]),
    db.prepare(`SELECT ${PROJECT_COLS}, wtoken FROM projects WHERE idempotency_key = ?`).bind(key),
  ]);
  const { wtoken, ...row } = (res.at(-1)!.results as (ProjectRow & { wtoken: string })[])[0];
  if (c.caller.lane && row.lane !== c.caller.lane) throw wrongLane();
  return json(await full(db, row), wtoken === token ? 201 : 200);
}

/**
 * GET /projects: summaries with section counts by derived state, newest update first; v3.34 `change_seq` is the last change log seq (0 when none).
 * v3.37: `estimate` (the latest planning job's) and `remaining`, the build-time range summed over open non-plan jobs.
 * v3.90: `jobs`, the count of every non-plan job (section and change) and of those done.
 */
export async function listProjects(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["lane", "state"]);
  const lane = readLane(c);
  const state = q.state === undefined ? null : oneOf(q.state, "state", PROJECT_STATES);
  const db = c.env.DB;
  const { results } = await db.prepare(
    `SELECT id, lane, kind, title, state, label, drive, doc_version, updated_at, verify_requested_at, verified_at, mode, goal,
       COALESCE((SELECT MAX(seq) FROM project_changes c WHERE c.project_id = projects.id), 0) AS change_seq,
       (SELECT estimate FROM jobs j WHERE j.project_id = projects.id AND j.project_role = 'plan' ORDER BY j.created_at DESC, j.id DESC LIMIT 1) AS estimate
     FROM projects WHERE (?1 IS NULL OR lane = ?1) AND (?2 IS NULL OR state = ?2) AND (?3 IS NULL OR id = ?3) ORDER BY updated_at DESC, id LIMIT 1000`,
  ).bind(lane, state, c.caller.projectId ?? null).all<{ id: string; estimate: unknown }>();
  const ids = JSON.stringify(results.map((p) => p.id));
  const sections = await loadSections(db, results.map((p) => p.id));
  const { results: counts } = await db.prepare(
    `SELECT project_id, COUNT(*) AS total, COUNT(CASE WHEN state = 'done' THEN 1 END) AS done,
       COUNT(CASE WHEN ${PROJECT_JOB_OPEN} THEN 1 END) AS open_jobs, COUNT(CASE WHEN ${PROJECT_JOB_OPEN} THEN json_extract(estimate, '$.min_minutes') END) AS sized_jobs,
       TOTAL(CASE WHEN ${PROJECT_JOB_OPEN} THEN json_extract(estimate, '$.min_minutes') END) AS min_minutes, TOTAL(CASE WHEN ${PROJECT_JOB_OPEN} THEN json_extract(estimate, '$.max_minutes') END) AS max_minutes
     FROM jobs WHERE project_id IN (SELECT value FROM json_each(?)) AND project_role IS NOT 'plan'
     GROUP BY project_id`,
  ).bind(ids).all<{ project_id: string; total: number; done: number; open_jobs: number; sized_jobs: number; min_minutes: number; max_minutes: number }>();
  const none = { total: 0, done: 0, open_jobs: 0, sized_jobs: 0, min_minutes: 0, max_minutes: 0 };
  return json(results.map((p) => {
    const states = [...sectionStates(sections.filter((s) => s.project_id === p.id)).values()];
    const sectionCounts = Object.fromEntries(SECTION_STATES.map((k) => [k, states.filter((s) => s === k).length]));
    const { project_id: _p, total, done, ...remaining } = counts.find((r) => r.project_id === p.id) ?? { project_id: p.id, ...none };
    return { ...p, estimate: parsedOrNull(p.estimate), remaining, jobs: { total, done }, sections: { total: states.length, ...sectionCounts } };
  }));
}

/**
 * One guarded write on project `id` (only while `guard` holds), with its event, its change log entry and `extra`
 * statements that act only when the project row carries the token. False when the guard matched nothing.
 */
async function write(c: Ctx, id: string, set: string, binds: unknown[], guard: string, gb: unknown[], type: string, ch: Change, extra: (token: string) => D1PreparedStatement[] = () => []): Promise<boolean> {
  const db = c.env.DB;
  const token = newToken();
  const m = meta(c, type);
  const [upd] = await db.batch([
    db.prepare(`UPDATE projects SET ${set ? `${set}, ` : ""}updated_at = ?, wtoken = ? WHERE id = ? AND ${guard} RETURNING id`).bind(...binds, m.at, token, id, ...gb),
    eventFor(db, "projects", token, m, PROJECT_DATA),
    logChange(db, "projects", token, ch, m.actor, m.at),
    ...extra(token),
  ]);
  return upd.results.length > 0;
}

/** PUT /projects/:id/doc: a new doc version, only on top of the version the writer read (409 version_conflict otherwise). */
async function putDoc(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["doc", "base_version", "note"]);
  const doc = reqStr(b.doc, "doc", 200_000);
  const base = int(b.base_version, "base_version");
  const note = str(b.note, "note", { optional: true, max: 4000 });
  const p = await head(c, c.params[0]);
  if (!(await write(c, p.id, "doc = ?, doc_version = doc_version + 1", [doc], "doc_version = ?", [base], "project.doc", { kind: "doc", text: note ?? "doc updated" })))
    throw new HttpError(409, "version_conflict", `the doc is past version ${base}; read it again`);
  return json(await full(c.env.DB, await head(c, p.id)));
}

interface SectionIn { key: string; title: string; summary: string; repo: string; related_repos: string[]; depends_on: string[]; priority: number | undefined }

function parseSections(v: unknown): SectionIn[] {
  if (!Array.isArray(v) || v.length > MAX_SECTIONS) throw badBody(`sections must be an array of at most ${MAX_SECTIONS} sections`);
  const out = v.map((x, i): SectionIn => {
    const n = `sections[${i}]`;
    if (!x || typeof x !== "object" || Array.isArray(x)) throw badBody(`${n} must be an object`);
    const o = x as Record<string, unknown>;
    onlyKeys(o, ["key", "title", "summary", "repo", "related_repos", "depends_on", "priority"]);
    if (typeof o.key !== "string" || !SECTION_KEY.test(o.key)) throw badBody(`${n}.key must be 1 to 40 of a-z, 0-9 and -`);
    const repo = repoName(o.repo, `${n}.repo`);
    const deps = o.depends_on ?? [];
    if (!Array.isArray(deps) || deps.some((d) => typeof d !== "string")) throw badBody(`${n}.depends_on must be an array of section keys`);
    return {
      key: o.key, title: reqStr(o.title, `${n}.title`, 1000), summary: reqStr(o.summary, `${n}.summary`, 100_000), repo,
      related_repos: o.related_repos === undefined ? [] : relatedRepos(o.related_repos, repo), depends_on: [...new Set(deps as string[])], priority: priorityBody(o.priority),
    };
  });
  const deps = new Map<string, string[]>();
  for (const s of out) {
    if (deps.has(s.key)) throw badBody(`section key ${s.key} is given twice`);
    deps.set(s.key, s.depends_on);
  }
  for (const s of out) {
    const unknown = s.depends_on.find((d) => !deps.has(d));
    if (unknown) throw badBody(`section ${s.key} depends on unknown section ${unknown}`);
  }
  const cycle = findCycle(deps);
  if (cycle) throw badBody(`section ${cycle} is part of a dependency cycle`);
  return out;
}

const sameSet = (a: string[], stored: string) => JSON.stringify([...a].sort()) === JSON.stringify((JSON.parse(stored) as string[]).sort());

/** PUT /projects/:id/sections: replaces the plan; a started section stays, with only its title, summary and priority changeable. A section sent without a priority keeps its own. */
async function putSections(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["sections", "estimate"]);
  const sections = parseSections(b.sections);
  const estimate = b.estimate === undefined ? null : JSON.stringify(estimateBody(b.estimate));
  const p = await head(c, c.params[0]);
  await assertHubRepos(c.env.DB, p.lane, sections.flatMap((s) => [s.repo, ...s.related_repos]));
  const db = c.env.DB;
  const byOwner = isOwner(c.caller);
  for (const s of await loadSections(db, [p.id])) {
    const n = sections.find((x) => x.key === s.key);
    if (!byOwner && s.priority_by_owner) {
      if (!n) throw forbidden(`the owner set the priority of section ${s.key}; only the owner removes it from the plan`);
      if (n.priority !== undefined && n.priority !== s.priority) throw forbidden(`the owner set the priority of section ${s.key}; no agent changes it`);
    }
    if (!s.job_id && s.tries === 0) continue;
    if (!n) throw badState(`section ${s.key} has started, so it stays in the plan`);
    if (n.repo !== s.repo || !sameSet(n.related_repos, s.related_repos) || !sameSet(n.depends_on, s.depends_on))
      throw badState(`section ${s.key} has started: only its title, summary and priority may change`);
  }
  const at = iso(c.now);
  await write(c, p.id, "", [], "1", [], "project.sections", { kind: "plan", text: `sections set (${sections.length})` }, (token) => [
    db.prepare(`DELETE FROM project_sections WHERE project_id = ? AND key NOT IN (SELECT value FROM json_each(?)) AND NOT ${LOCKED} AND (? OR NOT priority_by_owner) AND ${PROJECT_TOKEN}`)
      .bind(p.id, JSON.stringify(sections.map((s) => s.key)), byOwner ? 1 : 0, token),
    ...sections.map((s, i) => db.prepare(
      `INSERT INTO project_sections (id, project_id, key, position, title, summary, repo, related_repos, depends_on, priority, priority_by_owner, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${PROJECT_TOKEN}
       ON CONFLICT (project_id, key) DO UPDATE SET position = excluded.position, title = excluded.title, summary = excluded.summary,
         repo = CASE WHEN ${LOCKED} THEN project_sections.repo ELSE excluded.repo END,
         related_repos = CASE WHEN ${LOCKED} THEN project_sections.related_repos ELSE excluded.related_repos END,
         depends_on = CASE WHEN ${LOCKED} THEN project_sections.depends_on ELSE excluded.depends_on END,
         priority = CASE WHEN excluded.priority_by_owner >= project_sections.priority_by_owner THEN COALESCE(?, project_sections.priority) ELSE project_sections.priority END,
         priority_by_owner = MAX(project_sections.priority_by_owner, excluded.priority_by_owner), updated_at = excluded.updated_at`,
    ).bind(crypto.randomUUID(), p.id, s.key, i, s.title, s.summary, s.repo, JSON.stringify(s.related_repos), JSON.stringify(s.depends_on), s.priority ?? DEFAULT_PRIORITY, byOwner && s.priority !== undefined ? 1 : 0, at, at, token, s.priority ?? null)),
    // v3.32: the whole project's estimate lives on its latest planning job, the one GET /projects/:id reads it from.
    ...(estimate === null ? [] : [db.prepare(
      `UPDATE jobs SET estimate = ? WHERE id = (SELECT id FROM jobs WHERE project_id = ? AND project_role = 'plan' ORDER BY created_at DESC, id DESC LIMIT 1) AND ${PROJECT_TOKEN}`,
    ).bind(estimate, p.id, token)]),
  ]);
  return json(await full(db, await head(c, p.id)));
}

/** v3.30: starting the project closes its open plan job as done ("project started"), in the batch of the project's write. */
function closePlanJob(c: Ctx, id: string, token: string): D1PreparedStatement[] {
  const db = c.env.DB;
  const jtoken = newToken();
  const m = meta(c, "job.done");
  return [
    db.prepare(
      `UPDATE jobs SET state = 'done', note = 'project started', claimed_by = NULL, lease_expires_at = NULL, closed_at = ?, updated_at = ?, wtoken = ?
       WHERE project_id = ? AND project_role = 'plan' AND state NOT IN ('done', 'failed', 'dead') AND ${PROJECT_TOKEN}`,
    ).bind(m.at, m.at, jtoken, id, token),
    eventFor(db, "jobs", jtoken, m, JOB_DATA),
    ...closeQuestions(db, jtoken, { ...m, type: "question.closed" }),
  ];
}

/**
 * POST /projects/:id/state: going active needs a section, and a goal when managed; a device may only start, pause and
 * resume, and only the owner moves a started managed project back to planning (v3.113). v3.108: a managed project going active approves its limits draft, so with a draft only the owner does that.
 */
async function setState(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["state"]);
  const state = oneOf(b.state, "state", PROJECT_STATES);
  const p = await head(c, c.params[0]);
  if (c.caller.kind !== "person" && !DEVICE_MOVES.includes(`${p.state}>${state}`)) throw forbidden(`a device may not move a project from ${p.state} to ${state}`);
  if (state === "planning" && p.state !== "planning" && p.mode === "managed" && !isOwner(c.caller)) throw forbidden("only the owner moves a started managed project back to planning, where others may set its goal");
  const goesActive = state === "active";
  const draft = goesActive && p.mode === "managed" ? p.limits_draft : null;
  if (draft && !isOwner(c.caller)) throw forbidden("this start approves the project's limits, which only the owner does");
  const approved = draft === null ? null : nextLimits(p.limits, JSON.parse(draft) as LimitsList);
  const seen = goesActive ? " AND mode = ? AND limits IS ? AND limits_draft IS ?" : "";
  const ok = await write(c, p.id, `state = ?${approved ? ", limits = ?, limits_draft = NULL" : ""}`, [state, ...(approved ? [JSON.stringify(approved)] : [])],
    `state = ? AND (? != 'active' OR EXISTS (SELECT 1 FROM project_sections s WHERE s.project_id = projects.id) AND (mode = 'classic' OR goal IS NOT NULL))${seen}`,
    [p.state, state, ...(goesActive ? [p.mode, p.limits, p.limits_draft] : [])], "project.state", { kind: "scope", text: `state ${p.state} -> ${state}` },
    (token) => [
      ...(approved ? [logChange(c.env.DB, "projects", token, { kind: "scope", text: `limits version ${approved.version} set: ${draft}` }, c.caller.actor, iso(c.now))] : []),
      ...(goesActive && p.state === "planning" ? closePlanJob(c, p.id, token) : []),
    ]);
  if (!ok) {
    const now = await head(c, p.id);
    if (!goesActive || now.state !== p.state) throw badState(`the project is no longer ${p.state}`);
    if (now.limits_draft !== p.limits_draft || now.limits !== p.limits || now.mode !== p.mode) throw badState("the limits draft, the limits or the mode changed; read the project again before starting it");
    if (p.mode === "managed" && p.goal === null) throw badState("a managed project goes active only with a goal: set it with PATCH /projects/:id");
    throw badState("a project goes active only with at least one section");
  }
  return json(await full(c.env.DB, await head(c, p.id)));
}

/** POST /projects/:id/drive: only a person changes a project's drive (every project starts in plan). */
async function setDrive(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["drive"]);
  const drive = oneOf(b.drive, "drive", DRIVES);
  if (c.caller.kind !== "person") throw forbidden("only a person changes a project's drive");
  const p = await head(c, c.params[0]);
  await write(c, p.id, "drive = ?", [drive], "1", [], "project.state", { kind: "scope", text: `drive ${p.drive} -> ${drive}` });
  return json(await full(c.env.DB, await head(c, p.id)));
}

const LABEL = /^[a-z0-9][a-z0-9 -]{0,23}$/;

function labelBody(v: unknown): string | null {
  const label = v === null ? null : str(v, "label")!.trim().toLowerCase();
  if (label !== null && !LABEL.test(label)) throw badBody("label must be 1-24 of a-z, 0-9, space or -, starting with a letter or digit");
  return label;
}

/**
 * PATCH /projects/:id: the label (v3.87, the owner's own tag beside the state), goal and mode (v3.103), limits (v3.108).
 * A person sets label, goal and mode, the mode only while planning. A device sets only the goal and the limits draft,
 * and only while planning. The limits themselves are the owner's alone, and so is the goal of a started managed project
 * (v3.113).
 */
async function patchProject(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["label", "goal", "mode", "limits"]);
  if (Object.keys(b).length === 0) throw badBody("give label, goal, mode or limits");
  const label = b.label === undefined ? undefined : labelBody(b.label);
  const goal = b.goal === undefined ? undefined : goalBody(b.goal);
  const mode = b.mode === undefined ? undefined : oneOf(b.mode, "mode", PROJECT_MODES);
  const limits = b.limits === undefined ? undefined : limitsBody(b.limits);
  const person = c.caller.kind === "person";
  if (!person && label !== undefined) throw forbidden("only a person labels a project");
  if (!person && mode !== undefined) throw forbidden("only a person changes a project's mode");
  if (person && limits && !isOwner(c.caller)) throw forbidden("only the owner sets a project's limits");
  const p = await head(c, c.params[0]);
  if (!person && p.state !== "planning") throw forbidden("a device sets the goal and the limits draft only while the project is planning");
  const othersGoal = person && goal !== undefined && !isOwner(c.caller);
  if (othersGoal && p.mode === "managed" && p.state !== "planning") throw forbidden("only the owner changes the goal of a started managed project");
  if (mode === "managed" && p.kind === "workspace") throw badBody(WORKSPACE_CLASSIC);
  if (limits && (mode ?? p.mode) !== "managed") throw badState("only a managed project has limits");

  const sets: { col: string; value: string | null; log?: Change }[] = [];
  if (label !== undefined) sets.push({ col: "label", value: label, log: { kind: "note", text: `label ${p.label ?? "none"} -> ${label ?? "none"}` } });
  if (goal !== undefined) sets.push({ col: "goal", value: goal, log: { kind: "scope", text: `goal set: ${goal}` } });
  if (mode !== undefined) sets.push({ col: "mode", value: mode, log: { kind: "scope", text: `mode ${p.mode} -> ${mode}` } });
  if (limits && person) {
    const next = nextLimits(p.limits, limits);
    sets.push({ col: "limits", value: JSON.stringify(next), log: { kind: "scope", text: `limits version ${next.version} set: ${JSON.stringify(limits)}` } }, { col: "limits_draft", value: null });
  } else if (limits) {
    sets.push({ col: "limits_draft", value: JSON.stringify(limits), log: { kind: "scope", text: `limits draft set: ${JSON.stringify(limits)}` } });
  }
  const [first, ...rest] = sets.flatMap((s) => s.log ?? []);
  const guards = [person && mode === undefined ? "1" : "state = 'planning'", ...(othersGoal ? ["(mode = 'classic' OR state = 'planning')"] : []), ...(limits ? ["mode = ? AND limits IS ?"] : [])];
  const ok = await write(c, p.id, sets.map((s) => `${s.col} = ?`).join(", "), sets.map((s) => s.value), guards.join(" AND "), limits ? [p.mode, p.limits] : [], "project.change", first,
    (token) => rest.map((log) => logChange(c.env.DB, "projects", token, log, c.caller.actor, iso(c.now))));
  if (!ok) throw badState(limits ? "the project changed; read it again" : "the mode changes only while the project is planning, and so does a goal that is not the owner's");
  return json(await full(c.env.DB, await head(c, p.id)));
}

/** The section `key` of the project with its derived state; 404 when unknown. */
async function section(c: Ctx): Promise<{ p: ProjectRow; s: SectionRow; state: SectionState }> {
  const [id, key] = c.params;
  onlyKeys(jsonBody(c), []);
  const p = await head(c, id);
  const rows = await loadSections(c.env.DB, [p.id]);
  const s = rows.find((r) => r.key === key);
  if (!s) throw notFound("no such section");
  return { p, s, state: sectionStates(rows).get(key)! };
}

/** POST /projects/:id/sections/:key/retry: a failed section drops its job (which keeps its project_id) but keeps the priority the owner gave it; the tick restarts it. */
async function retry(c: Ctx): Promise<Response> {
  const { p, s, state } = await section(c);
  if (state !== "failed") throw badState(`only a failed section is retried; ${s.key} is ${state}`);
  const db = c.env.DB;
  const linked = "EXISTS (SELECT 1 FROM project_sections WHERE id = ? AND job_id = ?)";
  const ok = await write(c, p.id, "", [], linked, [s.id, s.job_id], "project.change", { kind: "section", text: `section ${s.key} retried (job ${s.job_id} failed)`, sectionKey: s.key, jobId: s.job_id }, (token) => [
    db.prepare(
      `UPDATE project_sections SET job_id = NULL, logged_state = NULL, updated_at = ?,
         (priority, priority_by_owner) = (SELECT CASE WHEN j.priority_by_owner THEN j.priority ELSE project_sections.priority END, MAX(j.priority_by_owner, project_sections.priority_by_owner) FROM jobs j WHERE j.id = project_sections.job_id)
       WHERE id = ? AND job_id = ? AND ${PROJECT_TOKEN}`,
    ).bind(iso(c.now), s.id, s.job_id, token),
  ]);
  if (!ok) throw badState(`section ${s.key} changed; read the project again`);
  return json(await full(db, await head(c, p.id)));
}

/** POST /projects/:id/sections/:key/skip: a ready, blocked or failed section counts as finished for its dependents. */
async function skip(c: Ctx): Promise<Response> {
  const { p, s, state } = await section(c);
  if (!["ready", "blocked", "failed"].includes(state)) throw badState(`only a ready, blocked or failed section is skipped; ${s.key} is ${state}`);
  const db = c.env.DB;
  const open = "EXISTS (SELECT 1 FROM project_sections WHERE id = ? AND skipped_at IS NULL AND job_id IS ?)";
  const ok = await write(c, p.id, "", [], open, [s.id, s.job_id], "project.change", { kind: "section", text: `section ${s.key} skipped`, sectionKey: s.key }, (token) => [
    db.prepare(`UPDATE project_sections SET skipped_at = ?, updated_at = ? WHERE id = ? AND skipped_at IS NULL AND ${PROJECT_TOKEN}`).bind(iso(c.now), iso(c.now), s.id, token),
  ]);
  if (!ok) throw badState(`section ${s.key} changed; read the project again`);
  return json(await full(db, await head(c, p.id)));
}

/**
 * POST /projects/:id/sections/start (v3.39): marks ready sections to start together; the tick starts each as an
 * ordinary job, so the listener's build limits queue the extra ones. On an active project they start at once.
 */
async function startSections(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["keys"]);
  const keys = b.keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_SECTIONS || new Set(keys).size !== keys.length || keys.some((k) => typeof k !== "string" || !SECTION_KEY.test(k)))
    throw badBody(`keys must be an array of 1 to ${MAX_SECTIONS} distinct section keys`);
  const p = await head(c, c.params[0]);
  if (!["planning", "active", "paused"].includes(p.state)) throw badState(`sections start only on a planning, active or paused project; this one is ${p.state}`);
  const db = c.env.DB;
  const rows = await loadSections(db, [p.id]);
  const states = sectionStates(rows);
  for (const k of keys as string[]) {
    const st = states.get(k);
    if (!st) throw notFound(`no such section: ${k}`);
    if (st !== "ready") throw badState(`only ready sections start; ${k} is ${st}`);
  }
  const at = iso(c.now);
  const ok = await write(c, p.id, "", [], "state IN ('planning', 'active', 'paused')", [], "project.change", { kind: "section", text: `sections ${keys.join(", ")} marked to start together` }, (token) => [
    db.prepare(`UPDATE project_sections SET start_requested_at = ?, updated_at = ? WHERE project_id = ? AND key IN (SELECT value FROM json_each(?)) AND job_id IS NULL AND skipped_at IS NULL AND ${PROJECT_TOKEN}`)
      .bind(at, at, p.id, JSON.stringify(keys), token),
  ]);
  if (!ok) throw badState("the project changed state; read it again");
  const now = await head(c, p.id);
  if (now.state === "active") {
    const stmts = projectStep(db, now, await loadSections(db, [p.id]), at);
    if (stmts.length) await db.batch(stmts);
  }
  return json(await full(db, await head(c, p.id)));
}

/** POST /projects/:id/jobs: a job started by hand (project_role change); v3.68: pm: keys (the project manager) are capped per 24 h. */
async function createJob(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["title", "prompt", "repo", "related_repos", "drive", "idempotency_key", "priority"]);
  const priority = priorityBody(b.priority);
  const title = reqStr(b.title, "title", 1000);
  const prompt = reqStr(b.prompt, "prompt", 100_000);
  const key = reqStr(b.idempotency_key, "idempotency_key", 500);
  const p = await head(c, c.params[0]);
  if (p.kind === "workspace" && (b.repo !== undefined || b.related_repos !== undefined)) throw badBody("a workspace job has no repo");
  const repo = b.repo === undefined ? (JSON.parse(p.repos) as string[])[0] ?? "" : repoName(b.repo, "repo");
  if (b.related_repos !== undefined && !repo) throw badBody("related_repos needs a repo");
  const related = b.related_repos === undefined ? [] : relatedRepos(b.related_repos, repo);
  const drive = b.drive === undefined ? p.drive : oneOf(b.drive, "drive", DRIVES);
  if (p.state === "archived") throw badState("an archived project takes no new jobs");
  await assertHubRepos(c.env.DB, p.lane, [repo, ...related].filter(Boolean));
  const db = c.env.DB;
  const id = crypto.randomUUID();
  const token = newToken();
  const m = meta(c, "job.created");
  const jobKey = `project:${p.id}:job:${key}`;
  const manager = key.startsWith("pm:");
  // The range on the unique idempotency_key index reads only this project's pm: jobs.
  const pmPrefix = `project:${p.id}:job:pm:`;
  const cap = manager ? " AND (SELECT COUNT(*) FROM jobs WHERE idempotency_key >= ? AND idempotency_key < ? AND created_at > ?) < ?" : "";
  const capBinds = manager ? [pmPrefix, `project:${p.id}:job:pm;`, iso(c.now - 86_400_000), MANAGER_JOBS_PER_DAY] : [];
  const res = await db.batch([
    ...jobInsert(db, { id, lane: p.lane, repo, related, title, prompt, key: jobKey, drive, projectId: p.id, role: "change", sectionKey: null, actor: m.actor, at: m.at, token, priority, byOwner: isOwner(c.caller) && priority !== undefined },
      `EXISTS (SELECT 1 FROM projects WHERE id = ? AND state != 'archived')${cap}`, [p.id, ...capBinds]),
    logChange(db, "jobs", token, { kind: "job", text: `job ${id} started: ${title}`, jobId: id }, m.actor, m.at),
    db.prepare("UPDATE projects SET updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM jobs WHERE wtoken = ?)").bind(m.at, p.id, token),
    db.prepare(`SELECT ${JOB_COLS}, wtoken FROM jobs WHERE idempotency_key = ?`).bind(jobKey),
  ]);
  const rows = res.at(-1)!.results as (JobRow & { wtoken: string })[];
  if (rows.length === 0 && manager) throw new HttpError(429, "manager_limit", `at most ${MANAGER_JOBS_PER_DAY} project manager (pm:) jobs per project in 24 hours`);
  if (rows.length === 0) throw badState("an archived project takes no new jobs");
  const { wtoken, ...row } = rows[0];
  return json((await withQuestions(db, [row as JobRow]))[0], wtoken === token ? 201 : 200);
}

/**
 * v3.77: an active AUTO project whose sections are all done or skipped and whose non-plan jobs have all ended (SQL on
 * `projects`). v3.116: a managed one also has its end written, because that queues its check.
 */
const FINISHABLE = `state = 'active' AND drive = 'auto' AND (mode IS NOT 'managed' OR verify_requested_at IS NOT NULL)
  AND EXISTS (SELECT 1 FROM project_sections s WHERE s.project_id = projects.id)
  AND NOT EXISTS (SELECT 1 FROM project_sections s WHERE s.project_id = projects.id AND s.skipped_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = s.job_id AND j.state = 'done'))
  AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.project_id = projects.id AND j.project_role IS NOT 'plan' AND j.state NOT IN ('done', 'failed', 'dead'))`;

/** v3.77 POST /projects/:id/finish: the manager's final verification passed; the AUTO project goes done with its proof logged. */
async function finish(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["proof"]);
  const proof = reqStr(b.proof, "proof", 4000);
  const p = await head(c, c.params[0]);
  if (!(await write(c, p.id, "state = 'done', verified_at = ?", [iso(c.now)], FINISHABLE, [], "project.state", { kind: "scope", text: `manager: verified: ${proof}` })))
    throw new HttpError(409, "not_ready", "the project finishes only when it is active and AUTO, every section is done or skipped and no non-plan job is open; a managed one also needs verify_requested_at");
  return json(await full(c.env.DB, await head(c, p.id)));
}

/** POST /projects/:id/changes: appends to the change log (the phase 2 agents log Builder changes with it). */
async function addChange(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["kind", "text", "job_id", "section_key"]);
  const ch: Change = {
    kind: oneOf(b.kind, "kind", ["note", "scope", "job"] as const), text: reqStr(b.text, "text", 4000),
    jobId: str(b.job_id, "job_id", { optional: true, max: 100 }), sectionKey: str(b.section_key, "section_key", { optional: true, max: 40 }),
  };
  const p = await head(c, c.params[0]);
  await write(c, p.id, "", [], "1", [], "project.change", ch);
  return json(await full(c.env.DB, await head(c, p.id)), 201);
}

const SCHEDULE_COLS = "id, project_id, cadence, at_hhmm, weekday, title, prompt, priority, priority_by_owner, next_run_at, ended_at, created_by, created_at, updated_at";
interface ScheduleRow { id: string; project_id: string; cadence: string; at_hhmm: string; weekday: Weekday | null; title: string; prompt: string; priority: number; priority_by_owner: number; next_run_at: string; ended_at: string | null }

/** The schedule fields of `b` over `base`: cadence daily (no weekday) or weekly (a weekday), at_hhmm Eastern, title, prompt, priority. */
function scheduleFields(b: Record<string, unknown>, base?: ScheduleRow) {
  const cadence = b.cadence === undefined && base ? base.cadence : oneOf(b.cadence, "cadence", ["daily", "weekly"] as const);
  const at = b.at_hhmm === undefined && base ? base.at_hhmm : b.at_hhmm;
  if (typeof at !== "string" || !HHMM.test(at)) throw badBody("at_hhmm must be a time HH:MM (24 h, hub time zone)");
  const weekday = cadence === "daily" ? null : b.weekday === undefined && base?.weekday ? base.weekday : oneOf(b.weekday, "weekday", WEEKDAYS);
  if (cadence === "daily" && b.weekday !== undefined && b.weekday !== null) throw badBody("weekday is only for a weekly schedule");
  return {
    cadence, at_hhmm: at, weekday,
    title: b.title === undefined && base ? base.title : reqStr(b.title, "title", 1000),
    prompt: b.prompt === undefined && base ? base.prompt : reqStr(b.prompt, "prompt", 100_000),
    priority: priorityBody(b.priority) ?? base?.priority ?? DEFAULT_PRIORITY,
  };
}

const nextRun = async (c: Ctx, f: { at_hhmm: string; weekday: Weekday | null }) =>
  iso(nextDaily(f.at_hhmm, c.now, (await loadSettings(c.env.DB)).timezone, f.weekday ?? undefined));

/** The schedule `sid` of project `p`; 404 when unknown. */
async function scheduleOf(c: Ctx, p: ProjectRow, sid: string): Promise<ScheduleRow> {
  const s = await c.env.DB.prepare(`SELECT ${SCHEDULE_COLS} FROM project_schedules WHERE id = ? AND project_id = ?`).bind(sid, p.id).first<ScheduleRow>();
  if (!s) throw notFound("no such schedule");
  return s;
}

/** POST /projects/:id/schedules (v3.57): a repeating schedule that adds one change job to the project on each run. */
export async function addSchedule(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["cadence", "at_hhmm", "weekday", "title", "prompt", "priority"]);
  const f = scheduleFields(b);
  const p = await head(c, c.params[0]);
  if (p.state === "done" || p.state === "archived") throw badState(`a ${p.state} project takes no schedule`);
  await assertHubRepos(c.env.DB, p.lane, (JSON.parse(p.repos) as string[]).slice(0, 1));
  const id = crypto.randomUUID();
  const at = iso(c.now);
  const next = await nextRun(c, f);
  await write(c, p.id, "", [], "1", [], "project.change", { kind: "scope", text: `schedule ${id} added: ${f.cadence}${f.weekday ? ` ${f.weekday}` : ""} at ${f.at_hhmm}: ${f.title}` }, (token) => [
    c.env.DB.prepare(
      `INSERT INTO project_schedules (id, project_id, cadence, at_hhmm, weekday, title, prompt, priority, priority_by_owner, next_run_at, created_by, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${PROJECT_TOKEN}`,
    ).bind(id, p.id, f.cadence, f.at_hhmm, f.weekday, f.title, f.prompt, f.priority, isOwner(c.caller) && b.priority !== undefined ? 1 : 0, next, c.caller.actor, at, at, token),
  ]);
  return json(await scheduleOf(c, p, id), 201);
}

/** GET /projects/:id/schedules: the project's schedules, stopped ones too, oldest first. */
export async function listSchedules(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const p = await head(c, c.params[0]);
  const { results } = await c.env.DB.prepare(`SELECT ${SCHEDULE_COLS} FROM project_schedules WHERE project_id = ? ORDER BY created_at, id`).bind(p.id).all();
  return json(results);
}

/** PATCH /projects/:id/schedules/:sid: new fields; the next run is worked out again. A stopped schedule is 409. */
export async function patchSchedule(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["cadence", "at_hhmm", "weekday", "title", "prompt", "priority"]);
  const p = await head(c, c.params[0]);
  const s = await scheduleOf(c, p, c.params[1]);
  const f = scheduleFields(b, s);
  const byOwner = isOwner(c.caller);
  if (!byOwner && s.priority_by_owner && f.priority !== s.priority) throw forbidden("the owner set this schedule's priority; no agent changes it");
  const ch: Change = { kind: "scope", text: `schedule ${s.id} changed: ${f.cadence}${f.weekday ? ` ${f.weekday}` : ""} at ${f.at_hhmm}: ${f.title}` };
  const next = await nextRun(c, f);
  const ok = await write(c, p.id, "", [], "EXISTS (SELECT 1 FROM project_schedules WHERE id = ? AND ended_at IS NULL AND priority = ? AND priority_by_owner = ?)", [s.id, s.priority, s.priority_by_owner], "project.change", ch, (token) => [
    c.env.DB.prepare(`UPDATE project_schedules SET cadence = ?, at_hhmm = ?, weekday = ?, title = ?, prompt = ?, priority = ?, priority_by_owner = ?, next_run_at = ?, updated_at = ? WHERE id = ? AND ended_at IS NULL AND ${PROJECT_TOKEN}`)
      .bind(f.cadence, f.at_hhmm, f.weekday, f.title, f.prompt, f.priority, byOwner && b.priority !== undefined ? 1 : s.priority_by_owner, next, iso(c.now), s.id, token),
  ]);
  if (!ok) throw badState("the schedule is stopped or its priority changed meanwhile; read it again");
  return json(await scheduleOf(c, p, s.id));
}

/** DELETE /projects/:id/schedules/:sid: stops the schedule (ended_at); it stays listed. Stopping a stopped one changes nothing. */
export async function stopSchedule(c: Ctx): Promise<Response> {
  const p = await head(c, c.params[0]);
  const s = await scheduleOf(c, p, c.params[1]);
  await write(c, p.id, "", [], "EXISTS (SELECT 1 FROM project_schedules WHERE id = ? AND ended_at IS NULL)", [s.id], "project.change", { kind: "scope", text: `schedule ${s.id} stopped` }, (token) => [
    c.env.DB.prepare(`UPDATE project_schedules SET ended_at = ?, updated_at = ? WHERE id = ? AND ended_at IS NULL AND ${PROJECT_TOKEN}`).bind(iso(c.now), iso(c.now), s.id, token),
  ]);
  return json(await scheduleOf(c, p, s.id));
}

/** GET /projects/:id/console (v3.76): the project console's view; 404 no_console when it has none. */
async function getConsole(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const p = await head(c, c.params[0]);
  const r = await projectConsoleStmt(c.env.DB, p.id).first<ConsoleRow & { last_seq: number }>();
  if (!r) throw new HttpError(404, "no_console", "this project has no console yet");
  return json(view(r, c.now, r.last_seq));
}

/** POST /projects/:id/console (v3.76): opens the project console once; 201 when new, 200 with the open one. */
async function openConsole(c: Ctx): Promise<Response> {
  onlyKeys(jsonBody(c), []);
  const p = await head(c, c.params[0]);
  const db = c.env.DB;
  const [ins, sel] = await db.batch([openProjectConsole(db, p.lane, p.id, p.title, iso(c.now)), projectConsoleStmt(db, p.id)]);
  const r = (sel.results as (ConsoleRow & { last_seq: number })[])[0];
  return json(view(r, c.now, r.last_seq), ins.results.length ? 201 : 200);
}

/** The project of a project console's turn; a lane terminal's turn is 409 not_project_console. */
function turnHead(c: Ctx): Promise<ProjectRow> {
  if (!c.caller.projectId) throw new HttpError(409, "not_project_console", "only a project console's turn has a project");
  return head(c, c.caller.projectId);
}

/** GET /console/project (v3.76): the turn's project with its schedules and its last 50 changes. */
export async function turnProject(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const p = await turnHead(c);
  const f = await full(c.env.DB, p);
  const { results: schedules } = await c.env.DB.prepare(`SELECT ${SCHEDULE_COLS} FROM project_schedules WHERE project_id = ? ORDER BY created_at, id`).bind(p.id).all();
  return json({ ...f, changes: f.changes.slice(-50), schedules });
}

/** POST /console/project/changes (v3.76): a note in the turn's project log. */
export async function turnNote(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["text"]);
  const text = reqStr(b.text, "text", 4000);
  const p = await turnHead(c);
  await write(c, p.id, "", [], "1", [], "project.change", { kind: "note", text });
  return json(await full(c.env.DB, await head(c, p.id)), 201);
}

async function get(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  return json(await full(c.env.DB, await head(c, c.params[0])));
}

export const projectRoutes: Route[] = [
  { method: "POST", pattern: /^\/projects$/, bases: ["device", "person"], handler: createProject },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/project$/, bases: ["device", "person"], handler: proposeProject },
  { method: "GET", pattern: /^\/projects$/, bases: ["device", "person"], handler: listProjects },
  { method: "GET", pattern: /^\/projects\/([^/]+)$/, bases: ["device", "person"], handler: get },
  { method: "GET", pattern: /^\/projects\/([^/]+)\/console$/, bases: ["person"], handler: getConsole },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/console$/, bases: ["person"], handler: openConsole },
  { method: "PATCH", pattern: /^\/projects\/([^/]+)$/, bases: ["device", "person"], handler: patchProject },
  { method: "PUT", pattern: /^\/projects\/([^/]+)\/doc$/, bases: ["device", "person"], handler: putDoc },
  { method: "PUT", pattern: /^\/projects\/([^/]+)\/sections$/, bases: ["device", "person"], handler: putSections },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/state$/, bases: ["device", "person"], handler: setState },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/drive$/, bases: ["device", "person"], handler: setDrive },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/sections\/start$/, bases: ["device", "person"], handler: startSections },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/sections\/([^/]+)\/retry$/, bases: ["device", "person"], handler: retry },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/sections\/([^/]+)\/skip$/, bases: ["device", "person"], handler: skip },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/jobs$/, bases: ["device", "person"], handler: createJob },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/changes$/, bases: ["device", "person"], handler: addChange },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/finish$/, bases: ["device", "person"], handler: finish },
  { method: "POST", pattern: /^\/projects\/([^/]+)\/schedules$/, bases: ["device", "person"], handler: addSchedule },
  { method: "GET", pattern: /^\/projects\/([^/]+)\/schedules$/, bases: ["device", "person"], handler: listSchedules },
  { method: "PATCH", pattern: /^\/projects\/([^/]+)\/schedules\/([^/]+)$/, bases: ["device", "person"], handler: patchSchedule },
  { method: "DELETE", pattern: /^\/projects\/([^/]+)\/schedules\/([^/]+)$/, bases: ["device", "person"], handler: stopSchedule },
];
