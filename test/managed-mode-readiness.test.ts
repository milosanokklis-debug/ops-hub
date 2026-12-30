import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice } from "./helpers";
import { addEvent, addFastFix, addFlag, addJob, copyJob, addLog, addProject, addQuestion, addRun, clearReadiness, DAY, MIN, readManagedMode, readyHub, settledQuestion } from "./readiness-helpers";

const PASS = { finished_work: "pass", settled_by_pm: "pass", cost_per_job: "pass", fast_fixes: "pass" };
beforeEach(clearReadiness);

describe("GET /managed-mode (contract v3.118)", () => {
  it("an empty hub has not enough data for every condition and is not ready", async () => {
    const m = await readManagedMode();
    expect([m.default_mode, m.ready, m.done_jobs]).toEqual(["classic", false, 0]);
    expect(m.states).toEqual({ finished_work: "not_enough_data", settled_by_pm: "not_enough_data", cost_per_job: "not_enough_data", fast_fixes: "not_enough_data" });
    expect(m.of("settled_by_pm").share).toBeNull();
    expect(m.of("cost_per_job")).toMatchObject({ managed: { cost_per_job: null }, classic: { cost_per_job: null } });
  });

  it("is ready when all four pass, with the numbers and the names of the finished projects", async () => {
    const { projects } = await readyHub();
    const m = await readManagedMode();
    expect([m.ready, m.states]).toEqual([true, PASS]);
    expect(m.targets).toMatchObject({ projects: 2, done_jobs: 20, settled_share: 0.8, ended_cases: 5, cost_jobs: 10, cost_days: 30, sample_jobs: 100 });
    expect(m.done_jobs).toBe(20);
    expect((m.of("finished_work").projects as { id: string; title: string }[]).sort((a, b) => a.title.localeCompare(b.title))).toEqual([{ id: projects[0], title: "Pilot one" }, { id: projects[1], title: "Pilot two" }]);
    expect(m.of("settled_by_pm")).toMatchObject({ settled: 5, ended: 5, open: 0, share: 1, jobs: 20 });
    expect(m.of("cost_per_job")).toMatchObject({ managed: { cost_usd: 20, done_jobs: 20, jobs: 20, without_cost: 0, cost_per_job: 1 }, classic: { cost_usd: 20, done_jobs: 10, cost_per_job: 2 } });
    expect(m.of("fast_fixes")).toMatchObject({ open: 0, merged: 0, closed: 0, undone: 0, dropped: 0 });
  });

  it("a device cannot read it", async () => {
    expect([403, 404]).toContain((await deviceCall(await makeDevice("work"), "GET", "/managed-mode")).status);
  });
});

describe("finished work", () => {
  it("19 done jobs are not enough, for any condition; the 20th is", async () => {
    const { projects, jobs } = await readyHub();
    await env.DB.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").bind(jobs[19]).run();
    const m = await readManagedMode();
    expect([m.ready, m.done_jobs]).toEqual([false, 19]);
    expect(new Set(Object.values(m.states))).toEqual(new Set(["not_enough_data"]));
    await addJob(projects[1], { cost: 0 });
    expect((await readManagedMode()).ready).toBe(true);
  });

  it("one finished project is not enough, and nothing else changes", async () => {
    const { projects } = await readyHub();
    await env.DB.prepare("UPDATE projects SET state = 'active' WHERE id = ?").bind(projects[1]).run();
    const m = await readManagedMode();
    expect([m.ready, m.done_jobs, m.states]).toEqual([false, 20, { ...PASS, finished_work: "not_enough_data" }]);
  });

  it("counts an archived project only when it was verified, and none without a done job; a plan job is no finished job", async () => {
    await addJob(await addProject({ state: "archived", verified: true, title: "Verified" }));
    await addJob(await addProject({ state: "archived", title: "Given up" }));
    await addJob(await addProject({ title: "Plan only" }), { role: "plan" });
    await addJob(await addProject({ title: "Failed only" }), { state: "failed" });
    const m = await readManagedMode();
    expect((m.of("finished_work").projects as { title: string }[]).map((p) => p.title)).toEqual(["Verified"]);
    expect(m.done_jobs).toBe(2);
  });

  it("classic projects and standing boards never enter the managed numbers", async () => {
    const classic = await addProject({ mode: "classic" });
    for (let i = 0; i < 25; i++) {
      const j = await addJob(classic, { cost: 1 });
      await addJob(null, { cost: 1 });
      if (i < 6) await settledQuestion(classic, j);
    }
    const m = await readManagedMode();
    expect(m.done_jobs).toBe(0);
    expect(m.of("finished_work").projects).toEqual([]);
    expect(m.of("settled_by_pm")).toMatchObject({ ended: 0, jobs: 0 });
    expect(m.of("cost_per_job")).toMatchObject({ managed: { jobs: 0 }, classic: { jobs: 0 } });
  });
});

describe("settled by the PM alone", () => {
  /** `settled` of `ended` with one more case on top of the ready hub's five. */
  const settledOf = async () => {
    const c = (await readManagedMode()).of("settled_by_pm");
    return [c.settled, c.ended, c.open];
  };

  it("fails alone below 80%, and passes at 80%", async () => {
    const { jobs } = await readyHub();
    await addQuestion(jobs[10]);
    expect((await readManagedMode()).states).toEqual(PASS); // 5 of 6
    await addQuestion(jobs[11]);
    const m = await readManagedMode();
    expect([m.ready, m.states]).toEqual([false, { ...PASS, settled_by_pm: "fail" }]);
    expect(m.of("settled_by_pm")).toMatchObject({ settled: 5, ended: 7 });
  });

  it("exactly 80% passes; 4 ended cases are not enough", async () => {
    const { jobs } = await readyHub();
    await env.DB.prepare("DELETE FROM questions WHERE job_id = ?").bind(jobs[0]).run();
    expect((await readManagedMode()).states).toEqual({ ...PASS, settled_by_pm: "not_enough_data" });
    await addQuestion(jobs[0]);
    const m = await readManagedMode();
    expect([m.of("settled_by_pm").share, m.states]).toEqual([0.8, PASS]);
  });

  it("a question the owner or another device answered is not the PM's, nor one the log names on another question", async () => {
    const { projects: [p], jobs } = await readyHub();
    await addQuestion(jobs[10]);
    expect(await settledOf()).toEqual([5, 6, 0]);
    await addLog(p, jobs[10], "manager: answer: x (question q-other on job j-other: y)");
    await addLog(p, jobs[10], "manager: note: seen");
    expect(await settledOf()).toEqual([5, 6, 0]);
  });

  it("an answer in the log counts only from a device, not from a person", async () => {
    const { projects: [p], jobs } = await readyHub();
    const q = await addQuestion(jobs[10]);
    await addLog(p, jobs[10], `manager: answer: x (question ${q} on job ${jobs[10]}: y)`, 2 * DAY - 5 * MIN, "person:owner@example.edu");
    expect(await settledOf()).toEqual([5, 6, 0]);
  });

  it("a devops or stalled flag is the PM's with its entry on that job, up to 10 minutes after the end", async () => {
    const { projects: [p], jobs } = await readyHub();
    await addFlag(jobs[10], "devops");
    await addLog(p, jobs[10], "manager: clear-flag: the runner is back (devops on job x)", 2 * DAY - 14 * MIN);
    await addFlag(jobs[11], "stalled");
    expect(await settledOf()).toEqual([6, 7, 0]);
    await addLog(p, jobs[11], "manager: restart: it hung (job x)", 2 * DAY - 16 * MIN); // 11 minutes after the end
    await addLog(p, jobs[11], "manager: restart: it hung (job x)", 2 * DAY + MIN); // before the case
    await addLog(p, jobs[10], "manager: restart: it hung (job x)"); // another job's
    expect(await settledOf()).toEqual([6, 7, 0]);
    await addFlag(jobs[12], "usage");
    await addFlag(jobs[12], "question");
    expect(await settledOf()).toEqual([6, 7, 0]);
  });

  it("an escalated error, or one stopped at a limit, is not the PM's", async () => {
    const { projects: [p], jobs } = await readyHub();
    await addFlag(jobs[10], "devops");
    await addLog(p, jobs[10], "manager: escalate: tried twice (Press login)");
    await addFlag(jobs[11], "devops");
    await addLog(p, jobs[11], "manager: PM limit: a new repo. Not done: job x");
    expect(await settledOf()).toEqual([5, 7, 0]);
  });

  it("only a known action on the job is the PM's, not an entry that writes something down", async () => {
    const { projects: [p], jobs } = await readyHub();
    await addFlag(jobs[10], "devops");
    for (const a of ["note: waiting for the owner (job x)", "remember: slow runner (point, item 3: x)", "forget: old (item 3: x)", "propose: slow (proposal 4 on hub-fixes, filed)", "reply: told the owner (message:7)", "priority: first (job x to 0)", "someday: an action of a later opsctl (job x)"]) await addLog(p, jobs[10], `manager: ${a}`);
    expect(await settledOf()).toEqual([5, 6, 0]);
  });

  it("a HELPMEE on the job or on the plan job during the case is not the PM's; one before it changes nothing", async () => {
    const { projects: [p, p2], jobs } = await readyHub();
    const plan = await addJob(p, { role: "plan" });
    const plan2 = await addJob(p2, { role: "plan" });
    for (const j of [jobs[7], jobs[8], jobs[15]]) {
      await addFlag(j, "devops");
      await addLog(j === jobs[15] ? p2 : p, j, "manager: clear-flag: fixed (devops on job x)");
    }
    expect(await settledOf()).toEqual([8, 8, 0]);
    await addFlag(jobs[7], "helpmee", { at: 2 * DAY - 2 * MIN });
    expect(await settledOf()).toEqual([7, 8, 0]);
    await addFlag(plan2, "helpmee", { at: 2 * DAY + DAY, ended: 2 * DAY + DAY - MIN });
    expect(await settledOf()).toEqual([7, 8, 0]);
    await addFlag(plan2, "helpmee", { at: 2 * DAY - 2 * MIN });
    expect(await settledOf()).toEqual([6, 8, 0]);
    await addFlag(plan, "helpmee", { at: 2 * DAY - 2 * MIN }); // the five questions and jobs[8] are of this project
    expect(await settledOf()).toEqual([0, 8, 0]);
  });

  it("a failure ends at the job's next retry or finish; without one it is open and not counted", async () => {
    const { projects: [p], jobs } = await readyHub();
    await addEvent(jobs[7], "job.failed", 2 * DAY);
    await addEvent(jobs[7], "job.retried", 2 * DAY - 5 * MIN);
    await addLog(p, jobs[7], "manager: retry: a flaky download (job x)");
    expect(await settledOf()).toEqual([6, 6, 0]);
    await addEvent(jobs[8], "job.failed", 2 * DAY);
    await addEvent(jobs[8], "job.done", 2 * DAY - 5 * MIN);
    expect(await settledOf()).toEqual([6, 7, 0]);
    const dead = await addJob(p, { state: "dead", cost: 0 });
    await addEvent(dead, "job.failed", 2 * DAY);
    await addQuestion(dead, { ended: null });
    expect(await settledOf()).toEqual([6, 7, 2]);
  });

  it("looks at the newest 100 closed jobs only, and not at open jobs", async () => {
    const { projects: [p] } = await readyHub();
    const old = await addJob(p, { closed: 3 * DAY });
    await addQuestion(old);
    await addQuestion(await addJob(p, { state: "building" }));
    expect(await settledOf()).toEqual([5, 6, 0]);
    await copyJob(await addJob(p), 79);
    const c = (await readManagedMode()).of("settled_by_pm");
    expect([c.settled, c.ended, c.jobs]).toEqual([5, 5, 100]);
  });
});

describe("cost per job", () => {
  it("fails alone when managed is dearer, and passes when equal", async () => {
    const { projects: [p] } = await readyHub();
    await addRun((await addJob(p, { state: "failed" })), 20); // 40 / 20 done = 2, the same as classic
    expect((await readManagedMode()).states).toEqual(PASS);
    await addJob(p, { role: "plan", cost: 1 }); // a plan job costs, and is no finished job
    const m = await readManagedMode();
    expect([m.ready, m.states]).toEqual([false, { ...PASS, cost_per_job: "fail" }]);
    expect(m.of("cost_per_job")).toMatchObject({ managed: { cost_usd: 41, done_jobs: 20, jobs: 22, cost_per_job: 2.05 } });
  });

  it("leaves out a job without a reported cost and says how many", async () => {
    const { projects: [p] } = await readyHub();
    await addJob(p);
    await addJob(p, { cost: null });
    expect((await readManagedMode()).of("cost_per_job")).toMatchObject({ managed: { cost_usd: 20, done_jobs: 20, jobs: 20, without_cost: 2, cost_per_job: 1 } });
  });

  it("needs 10 done jobs with a cost on both sides", async () => {
    const { jobs, classic } = await readyHub();
    const drop = (ids: string[]) => env.DB.prepare("DELETE FROM agent_runs WHERE job_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).run();
    await drop(jobs.slice(10));
    expect((await readManagedMode()).states.cost_per_job).toBe("pass");
    await drop(jobs.slice(9));
    expect((await readManagedMode()).states).toEqual({ ...PASS, cost_per_job: "not_enough_data" });
    await addRun(jobs[9], 1);
    const { id } = (await env.DB.prepare("SELECT id FROM jobs WHERE project_id = ? LIMIT 1").bind(classic).first<{ id: string }>())!;
    await drop([id]);
    expect((await readManagedMode()).states).toEqual({ ...PASS, cost_per_job: "not_enough_data" });
  });

  it("takes jobs created in the last 30 days, and classic jobs only from lanes with managed jobs", async () => {
    const { projects: [p], classic } = await readyHub();
    await addJob(p, { cost: 500, created: 31 * DAY });
    await addJob(classic, { cost: 500, created: 31 * DAY });
    await addJob(await addProject({ mode: "classic", lane: "personal" }), { lane: "personal", cost: 500 });
    await addJob(null, { cost: 500 });
    await addJob(p, { state: "building", cost: 500 });
    expect((await readManagedMode()).of("cost_per_job")).toMatchObject({ managed: { cost_usd: 20, jobs: 20 }, classic: { cost_usd: 20, jobs: 10 } });
  });

  it("compares the newest 100 jobs of each side", async () => {
    const { projects: [p], classic } = await readyHub();
    await addJob(p, { cost: 500, closed: 3 * DAY });
    await addJob(classic, { cost: 500, closed: 3 * DAY });
    await copyJob(await addJob(p, { cost: 1 }), 79);
    await copyJob(await addJob(classic, { cost: 1 }), 89);
    expect((await readManagedMode()).of("cost_per_job")).toMatchObject({ managed: { cost_usd: 100, jobs: 100 }, classic: { cost_usd: 110, jobs: 100 } });
  });
});

describe("fast fixes", () => {
  it("one that waits for its permanent PR fails alone; undone, dropped, closed and open ones do not", async () => {
    const { projects: [p], jobs } = await readyHub();
    for (const s of ["open", "closed", "closed", "undone", "dropped"]) await addFastFix(p, jobs[0], s);
    expect((await readManagedMode()).states).toEqual(PASS);
    await addFastFix(p, jobs[0], "merged");
    const m = await readManagedMode();
    expect([m.ready, m.states]).toEqual([false, { ...PASS, fast_fixes: "fail" }]);
    expect(m.of("fast_fixes")).toMatchObject({ open: 1, merged: 1, closed: 2, undone: 1, dropped: 1 });
  });

  it("fails also with too few jobs", async () => {
    const p = await addProject({ state: "active" });
    await addFastFix(p, await addJob(p), "merged");
    expect((await readManagedMode()).states.fast_fixes).toBe("fail");
  });
});
