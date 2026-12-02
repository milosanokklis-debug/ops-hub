/** Contract v3.27: projects (routes). The logic shared with the tick lives in src/projects.ts. */
import { eventFor, newToken } from "../events";
import { json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { jobInsert, loadSections, logChange, sectionStates, SECTION_STATES, type SectionRow, type SectionState } from "../projects";
import { badBody, LANES, oneOf, onlyKeys, repoName, reqStr } from "../validate";
import { SUMMARY_COLS } from "./jobs/list";
import { meta } from "./jobs/shared";
import { readLane } from "./lane-query";
import { wrongLane } from "./tasks";

const PROJECT_COLS = "id, lane, title, proposal, doc, doc_version, drive, state, repos, idempotency_key, created_by, created_at, updated_at";
const PROJECT_STATES = ["planning", "active", "paused", "done", "archived"] as const;
const PROJECT_DATA = "json_object('state', state, 'drive', drive, 'doc_version', doc_version)";
const MAX_REPOS = 10;

interface ProjectRow { id: string; lane: string; title: string; proposal: string; doc: string; doc_version: number; drive: string; state: string; repos: string; idempotency_key: string; created_by: string; created_at: string; updated_at: string }

/** The project; 404 when unknown, 403 wrong_lane when a device of the other lane asks. */
async function head(c: Ctx, id: string): Promise<ProjectRow> {
  const p = await c.env.DB.prepare(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`).bind(id).first<ProjectRow>();
  if (!p) throw notFound("no such project");
  if (c.caller.lane && p.lane !== c.caller.lane) throw wrongLane();
  return p;
}

const sectionView = (s: SectionRow, state: SectionState) => ({
  key: s.key, position: s.position, title: s.title, summary: s.summary, repo: s.repo, related_repos: JSON.parse(s.related_repos) as string[],
  depends_on: JSON.parse(s.depends_on) as string[], tries: s.tries, skipped_at: s.skipped_at, created_at: s.created_at, updated_at: s.updated_at, state,
  job: s.job_id ? { id: s.job_id, state: s.job_state, title: s.job_title, pr_url: s.job_pr_url, pr_urls: JSON.parse(s.job_pr_urls ?? "[]") as string[] } : null,
});

/** GET /projects/:id: the project with its sections, jobs and change log. */
async function full(db: D1Database, p: ProjectRow) {
  const sections = await loadSections(db, [p.id]);
  const states = sectionStates(sections);
  const { results: jobs } = await db.prepare(`SELECT ${SUMMARY_COLS}, project_role FROM jobs WHERE project_id = ? ORDER BY created_at, id`).bind(p.id).all<{ flags: string }>();
  const { results: changes } = await db.prepare(
    "SELECT * FROM (SELECT seq, kind, section_key, job_id, text, actor, created_at FROM project_changes WHERE project_id = ? ORDER BY seq DESC LIMIT 500) ORDER BY seq",
  ).bind(p.id).all();
  return {
    ...p, repos: JSON.parse(p.repos) as string[],
    sections: sections.map((s) => sectionView(s, states.get(s.key)!)),
    jobs: jobs.map((j) => ({ ...j, flags: JSON.parse(j.flags) as string[] })),
    changes,
  };
}

function projectRepos(v: unknown): string[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_REPOS) throw badBody(`repos must be an array of 1 to ${MAX_REPOS} owner/name`);
  const out: string[] = [];
  for (const item of v) {
    const r = repoName(item, "repos");
    if (!out.some((o) => o.toLowerCase() === r.toLowerCase())) out.push(r);
  }
  return out;
}

/** POST /projects: a project in PLAN drive, with its planning job (PLAN, qualifying) in the same batch. */
async function create(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["lane", "title", "proposal", "repos", "idempotency_key"]);
  const lane = oneOf(b.lane, "lane", LANES);
  const title = reqStr(b.title, "title", 1000);
  const proposal = reqStr(b.proposal, "proposal", 100_000);
  const repos = projectRepos(b.repos);
  const key = reqStr(b.idempotency_key, "idempotency_key", 500);
  if (c.caller.lane && lane !== c.caller.lane) throw wrongLane();
  const db = c.env.DB;
  const id = crypto.randomUUID();
  const token = newToken();
  const m = meta(c, "project.created");
  const res = await db.batch([
    db.prepare(
      `INSERT INTO projects (id, lane, title, proposal, repos, idempotency_key, created_by, created_at, updated_at, wtoken)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(id, lane, title, proposal, JSON.stringify(repos), key, m.actor, m.at, m.at, token),
    eventFor(db, "projects", token, m, PROJECT_DATA),
    logChange(db, "projects", token, { kind: "plan", text: "project created" }, m.actor, m.at),
    ...jobInsert(db, {
      id: crypto.randomUUID(), lane, repo: repos[0], related: repos.slice(1, 6), title: `Plan project: ${title}`, prompt: `${proposal}\n\nProject: ${id}`,
      key: `project:${id}:plan`, drive: "plan", projectId: id, role: "plan", sectionKey: null, actor: m.actor, at: m.at, token: newToken(),
    }, "EXISTS (SELECT 1 FROM projects WHERE wtoken = ?)", [token]),
    db.prepare(`SELECT ${PROJECT_COLS}, wtoken FROM projects WHERE idempotency_key = ?`).bind(key),
  ]);
  const { wtoken, ...row } = (res.at(-1)!.results as (ProjectRow & { wtoken: string })[])[0];
  if (c.caller.lane && row.lane !== c.caller.lane) throw wrongLane();
  return json(await full(db, row), wtoken === token ? 201 : 200);
}

/** GET /projects: summaries with section counts by derived state, newest update first. */
async function list(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["lane", "state"]);
  const lane = readLane(c);
  const state = q.state === undefined ? null : oneOf(q.state, "state", PROJECT_STATES);
  const db = c.env.DB;
  const { results } = await db.prepare(
    "SELECT id, lane, title, state, drive, doc_version, updated_at FROM projects WHERE (?1 IS NULL OR lane = ?1) AND (?2 IS NULL OR state = ?2) ORDER BY updated_at DESC, id LIMIT 1000",
  ).bind(lane, state).all<{ id: string }>();
  const sections = await loadSections(db, results.map((p) => p.id));
  return json(results.map((p) => {
    const states = [...sectionStates(sections.filter((s) => s.project_id === p.id)).values()];
    const counts = Object.fromEntries(SECTION_STATES.map((k) => [k, states.filter((s) => s === k).length]));
    return { ...p, sections: { total: states.length, ...counts } };
  }));
}

async function get(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  return json(await full(c.env.DB, await head(c, c.params[0])));
}

export const projectRoutes: Route[] = [
  { method: "POST", pattern: /^\/projects$/, bases: ["device", "person"], handler: create },
  { method: "GET", pattern: /^\/projects$/, bases: ["device", "person"], handler: list },
  { method: "GET", pattern: /^\/projects\/([^/]+)$/, bases: ["device", "person"], handler: get },
];
