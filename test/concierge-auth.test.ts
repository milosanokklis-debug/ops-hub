import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Lane } from "../src/auth";
import { countRows, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { newProject, type Project } from "./project-helpers";

const LANES: Lane[] = ["personal", "work", "hub"];
const HUB_REPO = "milosanokklis-debug/ops-hub";
interface Job { id: string; lane: string; state: string; created_by: string | null; questions: { id: string; answer: string | null; answered_by: string | null }[]; progress: { text: string; actor: string }[] }
interface Claim { turn_id: string; token: string; kind: string; messages: { body: Record<string, unknown> }[] }
interface Action { actor: string; subject_id: string; data: string }

let n = 0;
async function job(lane: Lane, state: string, drive = "auto"): Promise<string> {
  const id = `cc-${lane}-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, created_by, agent, tier, mode, drive)
     VALUES (?, ?, ?, ?, 'Concierge', 'p', ?, ?, 0, ?, ?, 'v3', 'person:owner@example.edu', 'ops-builder', 'sonnet', 'light', ?)`,
  ).bind(id, lane, HUB_REPO, `src/${id}`, id, state, at, at, drive).run();
  return id;
}
async function question(jobId: string): Promise<string> {
  const id = `q-${jobId}`;
  await env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?, ?, 'Which?', ?, 'owner')").bind(id, jobId, new Date().toISOString()).run();
  return id;
}
const input = (lane: Lane, repo = HUB_REPO) => ({ lane, repo, path: `src/new-${++n}`, title: "By the concierge", prompt: "Do it", idempotency_key: `cc-new-${Date.now()}-${n}`, flow: "v3" });
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;
const actions = async (subject: string) =>
  (await env.DB.prepare("SELECT actor, subject_id, data FROM events WHERE type = 'concierge.action' AND subject_id = ? ORDER BY id").bind(subject).all<Action>())
    .results.map((e) => ({ actor: e.actor, ...(JSON.parse(e.data) as Record<string, unknown>) }));

let hub: TestDevice;
let work: TestDevice;
beforeEach(async () => {
  await resetConsoles();
  hub = await makeDevice("hub");
  work = await makeDevice("work");
});

/** A live concierge turn of a hub device, started by the verified owner. */
async function conciergeTurn(): Promise<Claim> {
  expect((await personCall("POST", "/consoles/concierge/messages", { text: "go" })).status).toBe(201);
  const r = await consoleCall(hub, "POST", "/console/claim", { console: "concierge" });
  expect(r.status).toBe(200);
  return (await r.json()) as Claim;
}

describe("the concierge turn (v3.92)", () => {
  it("only a hub-lane device sees and claims it; its turn routes run it like a lane console's", async () => {
    await personCall("POST", "/consoles/concierge/messages", { text: "go" });
    const seen = (await (await consoleCall(hub, "GET", "/console/pending")).json()) as { turn: unknown; terminals: { terminal: number }[]; concierge: unknown };
    expect(seen).toMatchObject({ turn: null, concierge: [{ terminal: 1, turn: "owner", stop: false }] });
    expect(seen.terminals.map((t) => t.terminal)).toEqual([1]);
    for (const d of [work, await makeDevice("personal")]) {
      expect(await (await consoleCall(d, "GET", "/console/pending")).json()).not.toHaveProperty("concierge");
      const r = await consoleCall(d, "POST", "/console/claim", { console: "concierge" });
      expect(r.status).toBe(403);
      expect(await errorOf(r)).toBe("wrong_lane");
    }
    expect((await consoleCall(hub, "POST", "/console/claim", { console: "work" })).status).toBe(422);
    // The hub lane's own console has nothing waiting.
    expect((await consoleCall(hub, "POST", "/console/claim", {})).status).toBe(204);
    const r = await consoleCall(hub, "POST", "/console/claim", { console: "concierge" });
    const c = (await r.json()) as Claim;
    expect(c).toMatchObject({ kind: "owner", messages: [{ body: { text: "go" } }] });
    expect((await consoleCall(hub, "POST", "/console/messages", { messages: [{ kind: "text", body: { text: "Done.", spoken: "Done." } }] }, c.token)).status).toBe(200);
    expect((await consoleCall(hub, "POST", "/console/renew", {}, c.token)).status).toBe(200);
    const end = await consoleCall(hub, "POST", "/console/finish", { outcome: "done", session_id: "s1" }, c.token);
    expect(await end.json()).toMatchObject({ lane: "concierge", state: "idle", session_id: "s1" });
    const push = await env.DB.prepare("SELECT title, body, link FROM notifications WHERE dedupe_key = ?").bind(`console:concierge:1:${c.turn_id}`).first();
    expect(push).toEqual({ title: "Concierge replied", body: "", link: "/ops/work-mode/concierge" });
  });

  it.each(LANES)("lists, creates, submits, answers, approves, rejects, retries and cancels %s jobs, each write logged once", async (lane) => {
    const t = await conciergeTurn();
    const base = `/concierge/lanes/${lane}/jobs`;
    const ok = async (method: string, path: string, body?: unknown) => {
      const r = await consoleCall(hub, method, path, body, t.token);
      expect(r.status, `${method} ${path}`).toBeLessThan(300);
      return (await r.json()) as Job;
    };
    const logged = async (id: string, commands: string[]) =>
      expect(await actions(id)).toEqual(commands.map((command) => ({ actor: "concierge", lane, command, job_id: id, turn_id: t.turn_id, owner: "owner@example.edu" })));

    const made = await ok("POST", base, input(lane));
    expect(made).toMatchObject({ lane, state: "draft", created_by: "concierge" });
    expect((await ok("POST", `${base}/${made.id}/submit`, {})).state).toBe("qualifying");
    await logged(made.id, ["create", "submit"]);

    const a = await job(lane, "awaiting_approval", "plan");
    const approved = await ok("POST", `${base}/${a}/approve`, { note: "ok" });
    expect(approved.state).toBe("approved");
    expect(approved.progress.some((e) => e.actor === "concierge" && e.text === "approved by concierge: ok")).toBe(true);
    await logged(a, ["approve"]);

    const r = await job(lane, "awaiting_approval");
    expect((await ok("POST", `${base}/${r}/reject`, { note: "too big" })).state).toBe("qualifying");
    await logged(r, ["reject"]);

    const q = await job(lane, "needs_answers");
    const qid = await question(q);
    const answered = await ok("POST", `${base}/${q}/questions/${qid}/answer`, { answer: "Postgres" });
    expect(answered.questions[0]).toMatchObject({ answer: "Postgres", answered_by: "concierge" });
    await logged(q, ["answer"]);

    const f = await job(lane, "failed");
    expect(["approved", "qualifying"]).toContain((await ok("POST", `${base}/${f}/retry`, {})).state);
    await logged(f, ["retry"]);

    const c = await job(lane, "building");
    expect((await ok("POST", `${base}/${c}/cancel`, { note: "obsolete" })).state).toBe("cancelled");
    // A cancel that changes nothing logs nothing.
    await ok("POST", `${base}/${c}/cancel`, {});
    await logged(c, ["cancel"]);

    expect((await ok("GET", `${base}/${a}`)).id).toBe(a);
    const list = (await ok("GET", `${base}?fields=summary`)) as unknown as Job[];
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((j) => j.lane === lane)).toBe(true);
    await logged(a, ["approve"]);
  });

  it("keeps the hub_repos allowlist and refuses a job or question under the wrong lane, writing nothing", async () => {
    const t = await conciergeTurn();
    const events = await countRows("events");
    const refused = async (path: string, body: unknown, status: number, error: string) => {
      const r = await consoleCall(hub, "POST", `/concierge/lanes/${path}`, body, t.token);
      expect(r.status, path).toBe(status);
      expect(await errorOf(r), path).toBe(error);
    };
    await refused("hub/jobs", input("hub", "someone/else"), 403, "not_hub_repo");
    await refused("work/jobs", input("hub"), 403, "wrong_lane");
    const w = await job("work", "awaiting_approval");
    const b = await job("work", "needs_answers");
    const qid = await question(b);
    for (const verb of ["submit", "approve", "retry", "cancel"]) await refused(`hub/jobs/${w}/${verb}`, {}, 403, "wrong_lane");
    await refused(`personal/jobs/${w}/reject`, { note: "no" }, 403, "wrong_lane");
    await refused(`hub/jobs/${b}/questions/${qid}/answer`, { answer: "x" }, 403, "wrong_lane");
    expect((await consoleCall(hub, "GET", `/concierge/lanes/hub/jobs/${w}`, undefined, t.token)).status).toBe(403);
    // What only the owner decides is not a create option either.
    for (const extra of [{ drive: "plan" }, { start_at: "2027-01-01T00:00:00Z" }, { after: { job_id: w } }, { repeat: "daily" }])
      await refused("work/jobs", { ...input("work"), ...extra }, 422, "bad_body");
    expect(await countRows("events")).toBe(events);
  });

  it("has no route for anything outside its command table", async () => {
    const t = await conciergeTurn();
    const id = await job("work", "building", "plan");
    const none: [string, string, unknown?][] = [
      ["POST", `/concierge/lanes/work/jobs/${id}/allow-merge`, {}], ["POST", `/concierge/lanes/work/jobs/${id}/infra-approve`, {}],
      ["POST", `/concierge/lanes/work/jobs/${id}/drive`, { drive: "auto" }], ["POST", `/concierge/lanes/work/jobs/${id}/flags`, { kind: "devops", reason: "x" }],
      ["PATCH", `/concierge/lanes/work/jobs/${id}/schedule`, {}], ["GET", "/concierge/lanes/work/settings"],
      ["POST", "/concierge/lanes/work/console/reset", {}], ["POST", "/concierge/lanes/work/console/stop", {}],
      ["GET", "/concierge/lanes/other/jobs"], ["GET", "/concierge/lanes/concierge/jobs"],
    ];
    for (const [method, path, body] of none) expect((await consoleCall(hub, method, path, body, t.token)).status, `${method} ${path}`).toBe(404);
  });

  it("needs a live concierge turn of this device: no token, a lane console's, an ended or a stopping turn is refused", async () => {
    const path = "/concierge/lanes/work/jobs";
    const bad = async (d: TestDevice, token?: string) => {
      const r = await consoleCall(d, "GET", path, undefined, token);
      expect(r.status).toBe(401);
      expect(await errorOf(r)).toBe("bad_turn_token");
    };
    await bad(hub, await consoleTurn(hub));
    await bad(work, await consoleTurn(work));
    await resetConsoles();
    const t = await conciergeTurn();
    await bad(hub);
    await bad(hub, "nope");
    await bad(await makeDevice("hub"), t.token);
    // Nor does the concierge token open a lane console's routes.
    expect((await consoleCall(hub, "GET", "/console/jobs", undefined, t.token)).status).toBe(401);
    await personCall("POST", "/consoles/concierge/stop", {});
    expect((await consoleCall(hub, "GET", path, undefined, t.token)).status).toBe(409);
    await consoleCall(hub, "POST", "/console/finish", { outcome: "stopped" }, t.token);
    await bad(hub, t.token);
  });

  it("has no rights in a turn that no verified owner message started", async () => {
    const t = await conciergeTurn();
    await env.DB.prepare("UPDATE consoles SET turn_kind = 'event' WHERE lane = 'concierge'").run();
    expect((await consoleCall(hub, "GET", "/concierge/lanes/work/jobs", undefined, t.token)).status).toBe(403);
    await env.DB.prepare("UPDATE consoles SET turn_kind = 'owner' WHERE lane = 'concierge'").run();
    await env.DB.prepare("UPDATE console_messages SET body = json_remove(body, '$.owner') WHERE lane = 'concierge'").run();
    const r = await consoleCall(hub, "GET", "/concierge/lanes/work/jobs", undefined, t.token);
    expect(r.status).toBe(403);
    expect(await errorOf(r)).toBe("not_owner");
  });

  it("leaves the wall of the lane consoles: console:work still gets 403 wrong_lane on a hub job", async () => {
    const token = await consoleTurn(work);
    const h = await job("hub", "awaiting_approval");
    const r = await consoleCall(work, "POST", `/console/jobs/${h}/approve`, {}, token);
    expect(r.status).toBe(403);
    expect(await errorOf(r)).toBe("wrong_lane");
    const create = await consoleCall(work, "POST", "/console/jobs", input("hub"), token);
    expect(await errorOf(create)).toBe("wrong_lane");
  });
});

describe("the Concierge's projects (v3.120)", () => {
  const project = (lane: Lane, extra: Record<string, unknown> = {}) => ({
    lane, title: "Grades", proposal: "All grades in one place", repos: [HUB_REPO], mode: "managed", goal: "Every grade shows in the planner",
    idempotency_key: `cc-project-${Date.now()}-${++n}`, ...extra,
  });
  const projects = (lane: string) => `/concierge/lanes/${lane}/projects`;

  it.each(LANES)("lists the %s lane's projects only, and creates one that is managed and waits for the owner's start, logged once", async (lane) => {
    const t = await conciergeTurn();
    const b = project(lane);
    const made = async () => {
      const r = await consoleCall(hub, "POST", projects(lane), b, t.token);
      return [r.status, ((await r.json()) as Project).id] as const;
    };
    const [status, id] = await made();
    expect(status).toBe(201);
    const stored = await env.DB.prepare("SELECT lane, mode, goal, drive, state, created_by FROM projects WHERE id = ?").bind(id).first();
    expect(stored).toEqual({ lane, mode: "managed", goal: b.goal, drive: "plan", state: "planning", created_by: "concierge" });
    // The same request again is the same project and logs nothing.
    expect(await made()).toEqual([200, id]);
    expect(await actions(id)).toEqual([{ actor: "concierge", lane, command: "project-create", job_id: null, project_id: id, turn_id: t.turn_id, owner: "owner@example.edu" }]);
    const plan = await env.DB.prepare("SELECT id FROM jobs WHERE project_id = ?").bind(id).first<{ id: string }>();
    expect(await actions(plan!.id)).toEqual([]);

    const other = await newProject({ lane: lane === "work" ? "personal" : "work" });
    const list = (await (await consoleCall(hub, "GET", `${projects(lane)}?state=planning`, undefined, t.token)).json()) as { id: string; lane: string; goal: string | null }[];
    expect(list.find((p) => p.id === id)).toMatchObject({ lane, goal: b.goal });
    expect(list.map((p) => p.id)).not.toContain(other.id);
    expect(list.every((p) => p.lane === lane)).toBe(true);
  });

  it("refuses a project of another lane, a repo outside hub_repos, a missing goal, another mode and any owner's field, writing nothing", async () => {
    const t = await conciergeTurn();
    const count = async () => [await countRows("projects"), await countRows("jobs"), await countRows("events")];
    const before = await count();
    const refused = async (lane: string, body: unknown, status: number, error: string) => {
      const r = await consoleCall(hub, "POST", projects(lane), body, t.token);
      expect([r.status, await errorOf(r)], JSON.stringify(body)).toEqual([status, error]);
    };
    await refused("work", project("hub"), 403, "wrong_lane");
    await refused("hub", project("hub", { repos: ["someone/else"] }), 403, "not_hub_repo");
    for (const extra of [{ goal: undefined }, { goal: " " }, { mode: undefined }, { mode: "classic" }, { drive: "auto" }, { drive: "plan" }, { limits: {} }, { state: "active" }, { kind: "workspace" }])
      await refused("work", project("work", extra), 422, "bad_body");
    expect((await consoleCall(hub, "GET", `${projects("work")}?lane=hub`, undefined, t.token)).status).toBe(403);
    expect(await count()).toEqual(before);
  });

  it.each(LANES)("reads a %s project and creates a PLAN job in it, also when the project runs in AUTO, logged once", async (lane) => {
    const t = await conciergeTurn();
    const p = await newProject({ lane, repos: [HUB_REPO], mode: "managed", goal: "G" });
    await env.DB.prepare("UPDATE projects SET state = 'active', drive = 'auto' WHERE id = ?").bind(p.id).run();
    const at = `${projects(lane)}/${p.id}`;
    const b = { title: "Add a filter", prompt: "Filter by course", idempotency_key: `cc-pjob-${++n}` };
    const made = async () => {
      const r = await consoleCall(hub, "POST", `${at}/jobs`, b, t.token);
      return [r.status, ((await r.json()) as Job).id] as const;
    };
    const [status, id] = await made();
    expect(status).toBe(201);
    expect(await env.DB.prepare("SELECT lane, project_id, project_role, drive, repo, created_by FROM jobs WHERE id = ?").bind(id).first())
      .toEqual({ lane, project_id: p.id, project_role: "change", drive: "plan", repo: HUB_REPO, created_by: "concierge" });
    expect(await made()).toEqual([200, id]);
    expect(await actions(id)).toEqual([{ actor: "concierge", lane, command: "project-job", job_id: id, turn_id: t.turn_id, owner: "owner@example.edu" }]);
    const read = (await (await consoleCall(hub, "GET", at, undefined, t.token)).json()) as Project;
    expect(read).toMatchObject({ id: p.id, lane, sections: [] });
    expect(read.jobs.map((j) => j.id)).toContain(id);
  });

  it("refuses a job in another lane's, an ended or an unknown project, a repo outside hub_repos and a drive, writing nothing", async () => {
    const t = await conciergeTurn();
    const mine = await newProject({ lane: "hub", repos: [HUB_REPO] });
    const other = await newProject({ lane: "work" });
    const done = await newProject({ lane: "hub", repos: [HUB_REPO] });
    await env.DB.prepare("UPDATE projects SET state = 'done' WHERE id = ?").bind(done.id).run();
    const count = async () => [await countRows("jobs"), await countRows("events"), await countRows("project_changes")];
    const before = await count();
    const cases: [string, Record<string, unknown>, number, string][] = [
      [other.id, {}, 403, "wrong_lane"], ["nope", {}, 404, "not_found"], [done.id, {}, 409, "bad_state"], [mine.id, { repo: "someone/else" }, 403, "not_hub_repo"],
      [mine.id, { drive: "auto" }, 422, "bad_body"], [mine.id, { drive: "plan" }, 422, "bad_body"], [mine.id, { priority: 0 }, 422, "bad_body"], [mine.id, { title: undefined }, 422, "bad_body"],
    ];
    for (const [id, extra, status, error] of cases) {
      const r = await consoleCall(hub, "POST", `${projects("hub")}/${id}/jobs`, { title: "T", prompt: "P", idempotency_key: `cc-pjob-${++n}`, ...extra }, t.token);
      expect([r.status, await errorOf(r)], `${id} ${JSON.stringify(extra)}`).toEqual([status, error]);
    }
    expect((await consoleCall(hub, "GET", `${projects("hub")}/${other.id}`, undefined, t.token)).status).toBe(403);
    expect(await count()).toEqual(before);
  });

  it("has no route that starts a project or changes its drive, limits, goal, sections or schedules", async () => {
    const t = await conciergeTurn();
    const { id } = await newProject({ mode: "managed", goal: "G" });
    for (const [method, path] of [["POST", "/state"], ["POST", "/drive"], ["PATCH", ""], ["POST", "/limits"], ["POST", "/mode"], ["POST", "/goal"], ["PUT", "/sections"], ["POST", "/schedules"], ["PUT", "/doc"]])
      expect((await consoleCall(hub, method, `${projects("work")}/${id}${path}`, { state: "active" }, t.token)).status, `${method} ${path}`).toBe(404);
  });
});

describe("the relay to a lane console (v3.92)", () => {
  const relay = (token: string, lane: string, body: unknown) => consoleCall(hub, "POST", `/concierge/lanes/${lane}/console/messages`, body, token);

  it.each(LANES)("posts to terminal 1 of the %s console, logs it, and reads that lane's replies after a seq", async (lane) => {
    const t = await conciergeTurn();
    const d = await makeDevice(lane);
    const logs = (await actions(`console:${lane}`)).length;
    const r = await relay(t.token, lane, { text: "what is blocked?" });
    expect(r.status).toBe(201);
    const m = (await r.json()) as { seq: number };
    expect(m).toMatchObject({ lane, terminal: 1, role: "owner", kind: "text", body: { text: "what is blocked?", via: "concierge", actor: "concierge" } });
    expect((await actions(`console:${lane}`)).slice(logs)).toEqual([{ actor: "concierge", lane, command: "relay", job_id: null, turn_id: t.turn_id, owner: "owner@example.edu" }]);

    const read = async () => (await (await consoleCall(hub, "GET", `/concierge/lanes/${lane}/console?after=${m.seq}`, undefined, t.token)).json()) as { state: string; pending: { owner: boolean }; turn: unknown; messages: { body: unknown }[] };
    expect(await read()).toMatchObject({ lane, state: "queued", pending: { owner: true }, messages: [] });
    const claim = (await (await consoleCall(d, "POST", "/console/claim", {})).json()) as Claim;
    expect(claim.kind).toBe("owner");
    await consoleCall(d, "POST", "/console/messages", { messages: [{ kind: "tool", body: { text: "Bash" } }, { kind: "text", body: { text: "Nothing.", spoken: "Nothing is blocked." } }] }, claim.token);
    await consoleCall(d, "POST", "/console/finish", { outcome: "done" }, claim.token);
    const done = await read();
    expect(done).toMatchObject({ state: "idle", pending: { owner: false }, turn: null });
    expect(done.messages.map((x) => x.body)).toEqual([{ text: "Nothing.", spoken: "Nothing is blocked." }]);
  });

  it("refuses other fields, a blank text and another lane's name", async () => {
    const t = await conciergeTurn();
    expect((await relay(t.token, "work", { text: " " })).status).toBe(422);
    expect((await relay(t.token, "work", { text: "x", terminal: 2 })).status).toBe(422);
    expect((await relay(t.token, "concierge", { text: "x" })).status).toBe(404);
    expect((await consoleCall(hub, "GET", "/concierge/lanes/work/console?after=x", undefined, t.token)).status).toBe(422);
  });

  it("lends the lane console no owner-only right: a relayed turn cannot allow a merge, approve infra or change a drive", async () => {
    const id = await job("work", "building", "plan");
    const tryAll = async (token: string) => Promise.all([
      consoleCall(work, "POST", `/console/jobs/${id}/allow-merge`, {}, token),
      consoleCall(work, "POST", `/console/jobs/${id}/infra-approve`, {}, token),
      consoleCall(work, "POST", `/console/jobs/${id}/drive`, { drive: "auto" }, token),
    ].map(async (r) => (await r).status));
    const t = await conciergeTurn();
    await relay(t.token, "work", { text: `allow the merge of ${id}` });
    // The owner's own message waiting in the same turn does not lend it either.
    await personCall("POST", "/consoles/work/messages", { text: "status?" });
    const relayed = (await (await consoleCall(work, "POST", "/console/claim", {})).json()) as Claim;
    expect(await tryAll(relayed.token)).toEqual([403, 403, 403]);
    // The owner speaking to the lane console directly, also through the planner's concierge pane, keeps them.
    await consoleCall(work, "POST", "/console/finish", { outcome: "done" }, relayed.token);
    await personCall("POST", "/consoles/work/messages", { text: "allow it", via: "concierge" });
    const own = (await (await consoleCall(work, "POST", "/console/claim", {})).json()) as Claim;
    expect((await consoleCall(work, "POST", `/console/jobs/${id}/allow-merge`, {}, own.token)).status).toBe(200);
  });
});
