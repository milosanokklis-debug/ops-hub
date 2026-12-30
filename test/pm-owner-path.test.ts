/** Contract v3.122: on a board with a project manager only the manager raises something to the owner. */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleRow, resetConsoles } from "./console-helpers";
import { opsAlerts } from "../src/loops/ops";
import { projectsLoop } from "../src/projects";
import { newProject, sec } from "./project-helpers";

const REPO = "o/main";
const TIP = "a".repeat(40);
const TARGET = "b".repeat(40);
type Kind = "managed" | "standing" | "classic";
interface Q { id: string; text: string; audience: string; answer: string | null }
interface Job { id: string; state: string; board_id: string; questions: Q[]; flags: { kind: string; reason: string; cleared_at: string | null }[] }

let dev: TestDevice;
beforeEach(async () => {
  dev = await makeDevice("work");
});

const soon = () => new Date(Date.now() + 600_000).toISOString();
const hold = (id: string, state: string, more = "") =>
  env.DB.prepare(`UPDATE jobs SET state = ?, claimed_by = ?, lease_expires_at = ?, drive = 'auto'${more} WHERE id = ?`).bind(state, dev.id, soon(), id).run();
/** A job held by `dev` on a board with a manager (managed, standing) or without one (classic). */
async function newJob(kind: Kind, state = "building"): Promise<string> {
  const o = { title: "t", prompt: "p", idempotency_key: crypto.randomUUID() };
  const res = kind === "standing"
    ? await personCall("POST", "/jobs", { ...o, lane: "work", repo: REPO, path: ".", flow: "v3" })
    : await personCall("POST", `/projects/${(await newProject({ mode: kind, goal: "Ship it" })).id}/jobs`, o);
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  const { id } = (await res.json()) as { id: string };
  await hold(id, state);
  return id;
}
const read = async (id: string) => (await (await personCall("GET", `/jobs/${id}`)).json()) as Job;
const pushes = async (id: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE link LIKE ?").bind(`%${id}%`).first<{ n: number }>())!.n;
const deadPush = (id: string) => env.DB.prepare("SELECT 1 FROM notifications WHERE dedupe_key = ?").bind(`dead:${id}`).first();
const needs = async (id: string) => {
  const job = await read(id);
  const boards = (await (await personCall("GET", "/boards")).json()) as { id: string; needs_owner: { items: { job_id: string }[] } }[];
  return boards.find((b) => b.id === job.board_id)!.needs_owner.items.filter((n) => n.job_id === id).length;
};
/** What the lane console was sent about the job's questions, and since when an urgent event waits there. */
const consoleSees = async (id: string) => ({
  asked: (await env.DB.prepare("SELECT body FROM console_messages WHERE json_extract(body, '$.job_id') = ? ORDER BY seq").bind(id).all<{ body: string }>())
    .results.map((m) => JSON.parse(m.body) as { type: string; text: string | null; urgent: boolean }).filter((m) => m.type.startsWith("question.")),
  waits: !!(await consoleRow("work"))?.urgent_waiting_at,
});
const flag = (j: Job, kind: string) => j.flags.find((f) => f.kind === kind && !f.cleared_at)?.reason;
const ask = async (id: string, text: string, audience = "steven") => deviceCall(dev, "POST", `/queue/${id}/ask`, { text, audience });
const answer = async (q: string, text = "do this") => (await deviceCall(dev, "POST", `/questions/${q}/answer`, { answer: text })).status;
const raise = (q: string, note: string) => deviceCall(dev, "POST", `/questions/${q}/raise`, { note });

describe.each(["managed", "standing"] as const)("an item for the project manager of a %s board", (kind) => {
  it.each(["qualifying", "building"])("a %s job stores it; the owner gets no push and no count", async (state) => {
    const id = await newJob(kind, state);
    const res = await ask(id, "FOR THE PM (question)\nWhich colour?");
    expect(res.status, await res.clone().text()).toBe(200);
    const j = await read(id);
    expect(j.state).toBe(state === "qualifying" ? "needs_answers" : "building");
    expect(j.questions).toMatchObject([{ audience: "steven", text: "FOR THE PM (question)\nWhich colour?", answer: null }]);
    expect(flag(j, "helpmee")).toBeUndefined();
    expect([await pushes(id), await needs(id)]).toEqual([0, 0]);
    expect(await answer(j.questions[0].id)).toBe(200);
    expect((await read(id)).state).toBe(state === "qualifying" ? "qualifying" : "building");
  });

  it("the lane console hears of it only when the manager raises it", async () => {
    for (const state of ["qualifying", "building"]) {
      const id = await newJob(kind, state);
      await resetConsoles();
      await ask(id, "FOR THE PM (question)\nWhich colour?");
      expect(await consoleSees(id), state).toEqual({ asked: [], waits: false });
      expect((await raise((await read(id)).questions[0].id, "blue")).status).toBe(200);
      expect(await consoleSees(id), state).toMatchObject({
        asked: [{ type: "question.asked", text: "Which colour?\n\nPM: blue", urgent: state === "qualifying" }], waits: true,
      });
    }
  });

  it("an approved handoff closes what still waits for the manager", async () => {
    const id = await newJob(kind, "qualifying");
    await env.DB.prepare("UPDATE jobs SET handoff = 'h', agent = 'ops-builder', tier = 'sonnet', mode = 'light' WHERE id = ?").bind(id).run();
    await ask(id, "FOR THE PM (question)\nWhich colour?");
    expect((await read(id)).state).toBe("needs_answers");
    const res = await personCall("POST", `/jobs/${id}/approve`, {});
    expect(res.status, await res.clone().text()).toBe(200);
    const j = await read(id);
    expect([j.state, j.questions[0].answer]).toEqual(["approved", "(closed: the owner approved the handoff)"]);
    expect((await raise(j.questions[0].id, "n")).status).toBe(409);
  });

  it("an item on a job that waits for approval: the owner's approval closes it with its flag, a device's leaves it to be raised", async () => {
    await personCall("PUT", "/settings", { device_self_approve_work: true });
    for (const by of ["owner", "device"]) {
      const id = await newJob(kind);
      await ask(id, "FOR THE PM (sign-in)\nSign in at example.com");
      await env.DB.prepare("UPDATE jobs SET state = 'awaiting_approval', created_by = ?, handoff = 'h', agent = 'ops-builder', tier = 'sonnet', mode = 'light' WHERE id = ?")
        .bind(`device:${dev.id}`, id).run();
      const res = by === "owner" ? await personCall("POST", `/jobs/${id}/approve`, {}) : await deviceCall(dev, "POST", `/jobs/${id}/approve`, {});
      expect(res.status, await res.clone().text()).toBe(200);
      const j = await read(id);
      expect([by, j.questions[0].answer !== null, flag(j, "question") === undefined]).toEqual([by, by === "owner", by === "owner"]);
      expect((await raise(j.questions[0].id, "n")).status).toBe(by === "owner" ? 409 : 200);
    }
  });

  it("a qualifying job stays needs_answers while one of its questions still waits for the manager", async () => {
    const id = await newJob(kind, "qualifying");
    await ask(id, "FOR THE PM (question)\nA?");
    await hold(id, "qualifying");
    await ask(id, "FOR THE PM (question)\nB?");
    const { questions } = await read(id);
    expect(await answer(questions[0].id)).toBe(200);
    expect((await read(id)).state).toBe("needs_answers");
    expect(await answer(questions[1].id)).toBe(200);
    expect((await read(id)).state).toBe("qualifying");
  });

  it("the manager raises it: the owner's question, one HELPMEE, one push; only a person answers it then", async () => {
    const id = await newJob(kind);
    await ask(id, "FOR THE PM (question)\nMay it cost 5 USD?");
    const [q] = (await read(id)).questions;
    const res = await raise(q.id, "Needed: 5 USD. I recommend yes.");
    expect(res.status, await res.clone().text()).toBe(200);
    const j = await read(id);
    expect(j.questions).toMatchObject([{ id: q.id, audience: "owner", text: "May it cost 5 USD?\n\nPM: Needed: 5 USD. I recommend yes." }]);
    expect(flag(j, "helpmee")).toBe("PM: Needed: 5 USD. I recommend yes.\n\nMay it cost 5 USD?");
    expect(flag(j, "question")).toBeUndefined();
    expect(await pushes(id)).toBe(1);
    expect(await answer(q.id)).toBe(403);
    expect((await raise(q.id, "again")).status).toBe(409);
    expect((await personCall("POST", `/questions/${q.id}/answer`, { answer: "yes" })).status).toBe(200);
    expect(flag(await read(id), "helpmee")).toBeUndefined();
  });

  it("raises a planning question without a flag, and waits while another HELPMEE is open", async () => {
    const plan = await newJob(kind, "qualifying");
    await ask(plan, "FOR THE PM (question)\nWhich goal?");
    expect((await raise((await read(plan)).questions[0].id, "n")).status).toBe(200);
    const j = await read(plan);
    expect([j.state, j.questions[0].audience, flag(j, "helpmee")]).toEqual(["needs_answers", "owner", undefined]);
    expect(await needs(plan)).toBe(1);

    const id = await newJob(kind);
    await deviceCall(dev, "POST", `/jobs/${id}/flags`, { kind: "helpmee", reason: "first" });
    await ask(id, "FOR THE PM (question)\nSecond?");
    const q = (await read(id)).questions[0];
    expect((await raise(q.id, "n")).status).toBe(409);
    expect((await read(id)).questions[0]).toMatchObject({ audience: "steven", answer: null });
  });

  it.each([
    ["direction", "ART DIRECTION (site): pick one"], ["question", "ART DIRECTION (site): pick one"], ["new-repo", "NEW REPO: o/x"],
    ["sign-in", "HELPMEE (browser sign-in): x"], ["confirm", "HELPMEE (browser confirm): x"],
  ])("no device answers what only the owner decides (%s: %s), and its text stays exact when it is raised", async (k, text) => {
    const id = await newJob(kind);
    await ask(id, `FOR THE PM (${k}) {"a":1}\n${text}`);
    const q = (await read(id)).questions[0];
    expect(await answer(q.id, "approved")).toBe(403);
    expect((await raise(q.id, "n")).status).toBe(200);
    expect((await read(id)).questions[0]).toMatchObject({ audience: "owner", text });
  });

  it("a branch move that failed is the manager's flag, not a new HELPMEE", async () => {
    if (kind === "standing") await deviceCall(dev, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 5, units: { "standing-board-pm": "active" } });
    expect(await failedMove(await newJob(kind))).toEqual([undefined, expect.stringContaining("branch repair")]);
  });

  it("a dead job is the manager's: no push", async () => {
    if (kind === "standing") await deviceCall(dev, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 5, units: { "standing-board-pm": "active" } });
    const id = await newJob(kind, "dead");
    await env.DB.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
    await opsAlerts(env, Date.now());
    expect(await deadPush(id)).toBeNull();
  });
});

/** [helpmee, devops] of the job after the owner approved a branch move and the device could not make it. */
async function failedMove(id: string) {
  const res = await deviceCall(dev, "POST", `/jobs/${id}/branch-repairs`, { repo: REPO, tip: TIP, target: TARGET, commits: [{ sha: TIP, subject: "s" }], why: "wrong commit" });
  expect(res.status, await res.clone().text()).toBe(200);
  const r = (await res.json()) as { id: string };
  expect((await personCall("POST", `/branch-repairs/${r.id}/approve`, { tip: TIP, target: TARGET })).status).toBe(200);
  await deviceCall(dev, "POST", "/commands/claim");
  await env.DB.prepare("UPDATE job_flags SET cleared_at = ?, cleared_by = 'person:o' WHERE job_id = ?").bind(new Date().toISOString(), id).run();
  expect((await deviceCall(dev, "POST", `/branch-repairs/${r.id}/result`, { state: "failed", note: "n" })).status).toBe(200);
  const j = await read(id);
  return [flag(j, "helpmee"), flag(j, "devops")];
}

const gaveUp = async (mode: string) => {
  const p = await newProject({ mode, goal: "G" });
  await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] });
  expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
  expect((await personCall("POST", `/projects/${p.id}/drive`, { drive: "auto" })).status).toBe(200);
  const now = Date.now();
  await projectsLoop(env.DB, now);
  const { id } = (await env.DB.prepare("SELECT id FROM jobs WHERE project_id = ? AND project_role = 'section'").bind(p.id).first<{ id: string }>())!;
  await env.DB.prepare("UPDATE jobs SET state = 'dead', auto_retries = 3, updated_at = ? WHERE id = ?").bind(new Date(now - 86_400_000).toISOString(), id).run();
  await projectsLoop(env.DB, now + 300_000);
  const n = await env.DB.prepare("SELECT auto_retries AS n FROM jobs WHERE id = ?").bind(id).first("n");
  return { n, helpmee: flag(await read(id), "helpmee"), pushes: await pushes(id) };
};

describe("auto-retry gave up", () => {
  it("on a managed project the count goes on, so the listener sees a new fault, and the owner hears nothing", async () => {
    expect(await gaveUp("managed")).toEqual({ n: 4, helpmee: undefined, pushes: 0 });
  });
  it("on a classic project it is a HELPMEE as before", async () => {
    expect(await gaveUp("classic")).toEqual({ n: 4, helpmee: expect.stringContaining("auto-retry gave up"), pushes: 1 });
  });
});

describe("a board without a project manager keeps its path", () => {
  it("a question of a planned job still wakes the lane console", async () => {
    const id = await newJob("classic", "qualifying");
    await resetConsoles();
    await ask(id, "Which colour?", "owner");
    expect(await consoleSees(id)).toMatchObject({ asked: [{ type: "question.asked", text: "Which colour?", urgent: true }], waits: true });
  });

  it("owner questions, a failed branch move and a dead job reach the owner", async () => {
    const id = await newJob("classic");
    expect((await ask(id, "Which?", "owner")).status).toBe(200);
    expect([flag(await read(id), "helpmee"), await pushes(id)]).toEqual(["Which?", 1]);
    const qualifying = await newJob("classic", "qualifying");
    expect((await ask(qualifying, "Which?")).status).toBe(422);
    expect(await failedMove(await newJob("classic"))).toEqual([expect.stringContaining("branch repair"), undefined]);
    const dead = await newJob("classic", "dead");
    await env.DB.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").bind(new Date().toISOString(), dead).run();
    await opsAlerts(env, Date.now());
    expect(await deadPush(dead)).not.toBeNull();
  });

  it("a standing board whose devices do not say they run a manager, or fell silent, still pushes a dead job", async () => {
    const id = await newJob("standing", "dead");
    await env.DB.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
    await deviceCall(dev, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 5, units: { "standing-board-pm": "active" } });
    await env.DB.prepare("UPDATE heartbeats SET at = ?").bind(new Date(Date.now() - 3_600_000).toISOString()).run();
    await opsAlerts(env, Date.now());
    expect(await deadPush(id)).not.toBeNull();
  });

  it("a job of the old flow on a standing board, which its manager does not see, still pushes when it is dead", async () => {
    const id = await newJob("standing", "dead");
    await env.DB.prepare("UPDATE jobs SET flow = 'v1', updated_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
    await deviceCall(dev, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 5, units: { "standing-board-pm": "active" } });
    await opsAlerts(env, Date.now());
    expect(await deadPush(id)).not.toBeNull();
  });

  it("only a marked question is raised, by a device of its lane", async () => {
    const id = await newJob("managed");
    await ask(id, "A plain one");
    const q = (await read(id)).questions[0];
    expect((await raise(q.id, "n")).status).toBe(409);
    await ask(id, "FOR THE PM (question)\nMine?");
    const marked = (await read(id)).questions.find((x) => x.text.startsWith("FOR"))!;
    const other = await makeDevice("hub");
    expect((await deviceCall(other, "POST", `/questions/${marked.id}/raise`, { note: "n" })).status).toBe(403);
  });
});
