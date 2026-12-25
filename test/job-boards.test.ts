import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { auditorsLoop } from "../src/loops/auditors";
import { scheduledLoop } from "../src/loops/scheduled";
import { projectsLoop } from "../src/projects";
import { consoleCall, consoleTurn } from "./console-helpers";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject, sec } from "./project-helpers";

const db = env.DB;
const HUB = "milosanokklis-debug/ops-hub";
const T = Date.parse("2026-12-08T14:00:00.000Z");
const PROOF = [{ kind: "cmd", command: "x", exit: 0 }];
let n = 0;
let hub: TestDevice;
let work: TestDevice;

type Placed = { id: string; priority: number; board_id: string };
const jobBody = (lane: string, extra: Record<string, unknown> = {}) => ({ lane, repo: lane === "hub" ? HUB : "o/r", path: ".", title: "T", prompt: "P", idempotency_key: `board-${++n}`, ...extra });
async function made(r: Response): Promise<Placed> {
  expect(r.status).toBe(201);
  const b = (await r.json()) as Placed & { job?: Placed };
  return b.job ?? b;
}
const at = (j: Placed) => [j.priority, j.board_id];
/** The job as GET /jobs/:id shows it. */
const read = async (id: string) => at((await (await personCall("GET", `/jobs/${id}`)).json()) as Placed);
const jobOf = async (where: string, ...binds: unknown[]) => (await db.prepare(`SELECT id FROM jobs WHERE ${where}`).bind(...binds).first<{ id: string }>())!.id;
const active = async () => {
  const p = await newProject();
  await db.prepare("UPDATE projects SET state = 'active' WHERE id = ?").bind(p.id).run();
  return p;
};
async function finding(auditor: string): Promise<string> {
  const r = await personCall("POST", "/admin/findings", { auditor, target: "t", kind: "k", fingerprint: `fp-${++n}`, summary: "s", proof: PROOF });
  return ((await r.json()) as { id: string }).id;
}
const fixBody = (extra: Record<string, unknown> = {}) => ({ repo: HUB, title: "T", prompt: "P", handoff: "# H", agent: "ops-builder", tier: "sonnet", ...extra });

beforeAll(async () => {
  hub = await makeDevice("hub");
  work = await makeDevice("work");
});

describe("every new job gets a priority and one board (v3.103)", () => {
  it("POST /jobs by a person, a device and a console: P2 on the lane's General board", async () => {
    for (const lane of ["personal", "work", "hub"]) expect(at(await made(await personCall("POST", "/jobs", jobBody(lane))))).toEqual([2, `general-${lane}`]);
    expect(at(await made(await deviceCall(work, "POST", "/jobs", jobBody("work"))))).toEqual([2, "general-work"]);
    const turn = await consoleTurn(work);
    expect(at(await made(await consoleCall(work, "POST", "/console/jobs", jobBody("work"), turn)))).toEqual([2, "general-work"]);
  });

  it("an explicit priority wins and picks the hub board; another lane stays on General", async () => {
    for (const [priority, board] of [[0, "hub-fixes"], [1, "hub-fixes"], [2, "general-hub"], [3, "agent-improvement"]]) {
      expect(at(await made(await personCall("POST", "/jobs", jobBody("hub", { priority }))))).toEqual([priority, board]);
    }
    const j = await made(await personCall("POST", "/jobs", jobBody("work", { priority: 0 })));
    expect(at(j)).toEqual([0, "general-work"]);
    expect(await read(j.id)).toEqual([0, "general-work"]);
    const list = (await (await deviceCall(work, "GET", "/jobs?fields=summary")).json()) as Placed[];
    expect(at(list.find((x) => x.id === j.id)!)).toEqual([0, "general-work"]);
  });

  it("a caller's own idempotency key does not raise the priority", async () => {
    expect(at(await made(await personCall("POST", "/jobs", jobBody("hub", { idempotency_key: "kit-fault:mine:1" }))))).toEqual([2, "general-hub"]);
  });

  it("a bad priority is 422 on both routes and makes no job", async () => {
    const p = await newProject();
    const before = await countRows("jobs");
    for (const priority of [-1, 4, 1.5, "1", null]) {
      expect((await personCall("POST", "/jobs", jobBody("work", { priority }))).status, String(priority)).toBe(422);
      expect((await personCall("POST", `/projects/${p.id}/jobs`, { title: "T", prompt: "P", idempotency_key: `bad-${++n}`, priority })).status, String(priority)).toBe(422);
    }
    expect(await countRows("jobs")).toBe(before);
  });

  it("project jobs (plan, section, change, schedule, project console) are P2 on the project's board", async () => {
    const p = await active();
    expect(await read(p.jobs[0].id)).toEqual([2, p.id]);

    const change = (extra: Record<string, unknown> = {}) => personCall("POST", `/projects/${p.id}/jobs`, { title: "T", prompt: "P", idempotency_key: `c-${++n}`, ...extra });
    expect(at(await made(await change()))).toEqual([2, p.id]);
    expect(at(await made(await change({ priority: 1 })))).toEqual([1, p.id]);

    await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] });
    await projectsLoop(db, T);
    expect(await read(await jobOf("project_id = ? AND project_role = 'section'", p.id))).toEqual([2, p.id]);

    const s = (await (await personCall("POST", `/projects/${p.id}/schedules`, { cadence: "daily", at_hhmm: "09:00", title: "D", prompt: "P" })).json()) as { id: string };
    await db.prepare("UPDATE project_schedules SET next_run_at = ? WHERE id = ?").bind(new Date(T).toISOString(), s.id).run();
    await scheduledLoop(db, T);
    expect(await read(await jobOf("idempotency_key LIKE ?", `sched:${s.id}:%`))).toEqual([2, p.id]);

    const ws = await newProject({ kind: "workspace", repos: [] });
    await personCall("POST", `/projects/${ws.id}/console`, {});
    const con = await db.prepare("SELECT terminal FROM consoles WHERE project_id = ?").bind(ws.id).first<{ terminal: number }>();
    await personCall("POST", `/consoles/work/messages?terminal=${con!.terminal}`, { text: "go" });
    const claim = (await (await consoleCall(work, "POST", "/console/claim", { terminal: con!.terminal })).json()) as { token: string };
    const { repo: _r, ...noRepo } = jobBody("work");
    expect(at(await made(await consoleCall(work, "POST", "/console/jobs", noRepo, claim.token)))).toEqual([2, ws.id]);
  });

  it("a kit fault is P0 and a Taskmaster fix P1, on Hub fixes; a work-lane Taskmaster fix is on General", async () => {
    const src = await made(await deviceCall(work, "POST", "/jobs", jobBody("work")));
    const fault = { repo: HUB, fingerprint: `f-${++n}`, title: "T", evidence: "e", fix_wanted: "f", source_job_id: src.id };
    expect(at(await made(await deviceCall(work, "POST", "/kit-faults", fault)))).toEqual([0, "hub-fixes"]);

    for (const [d, board] of [[hub, "hub-fixes"], [work, "general-work"]] as const) {
      const id = `checked-${d.lane}`;
      const now = new Date().toISOString();
      await db.prepare(
        `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, handoff, standing_board)
         VALUES (?1, ?2, ?3, '.', 't', 'p', ?1, 'done', ?4, ?4, ?4, 'v3', '# h', 'general-' || ?2)`,
      ).bind(id, d.lane, HUB, now).run();
      await db.prepare("INSERT INTO job_checks (id, job_id, lane, round, trigger, queued_at) VALUES ('c-' || ?1, ?1, ?2, 1, 'done', ?3)").bind(id, d.lane, now).run();
      const check = (await (await deviceCall(d, "POST", "/checks/claim", { idle: true })).json()) as { id: string; token: string };
      const r = await deviceCall(d, "POST", `/checks/${check.id}/fix`, { token: check.token, fingerprint: "x", title: "T", evidence: "e", fix_wanted: "f", repo: HUB });
      expect(at(await made(r))).toEqual([1, board]);
    }
  });

  it("audit runs and test runs are P3 on Agent improvement", async () => {
    const test = await made(await personCall("POST", "/admin/auditors/agent-audit/test", { target: "t" }));
    expect(at(test)).toEqual([3, "agent-improvement"]);
    await db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(test.id).run();
    await db.prepare("UPDATE improvement_agents SET enabled = key = 'hub-audit', next_run_at = ?").bind(new Date(T).toISOString()).run();
    await auditorsLoop(db, T);
    expect(await read(await jobOf("auditor = 'hub-audit'"))).toEqual([3, "agent-improvement"]);
  });

  it("a finding's fix is P1, or P3 when an improver filed it; dry_run shows the same", async () => {
    for (const [auditor, want] of [["agent-audit", [1, "hub-fixes"]], ["agent-improver", [3, "agent-improvement"]], ["hub-improver", [3, "agent-improvement"]]] as const) {
      const id = await finding(auditor);
      const dry = (await (await personCall("POST", `/admin/findings/${id}/fix`, fixBody({ dry_run: true }))).json()) as { job: Placed };
      expect(at(dry.job), auditor).toEqual(want);
      expect(at(await made(await personCall("POST", `/admin/findings/${id}/fix`, fixBody()))), auditor).toEqual(want);
    }
  });

  it("a v1 job keeps exactly the v1 shape", async () => {
    const r = await personCall("POST", "/jobs", jobBody("work", { flow: "v1" }));
    expect(Object.keys((await r.json()) as object).sort()).toEqual(
      ["attempts", "id", "idempotency_key", "lane", "lease_expires_at", "note", "path", "pr_url", "prompt", "questions", "repo", "state", "title"]);
  });

  it("no job is on both or neither of a project and a standing board", async () => {
    expect(await countRows("jobs")).toBeGreaterThan(20);
    expect(await countRows("jobs", "(project_id IS NULL) = (standing_board IS NULL)")).toBe(0);
  });
});
