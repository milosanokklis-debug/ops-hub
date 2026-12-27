import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { consoleCall, consoleTurn } from "./console-helpers";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { buildingJob, jobRow, prEvent, prUrl, review } from "./multi-pr-helpers";

const REASON = "the provider removed the API";
const body = (more: Record<string, unknown> = {}) => ({ items: ["3"], reason: REASON, ...more });
const byPerson = (id: string, b: unknown) => personCall("POST", `/jobs/${id}/close-unmet`, b);
const byConsole = async (d: TestDevice, id: string, b: unknown, kind: "owner" | "event" = "owner") =>
  consoleCall(d, "POST", `/console/jobs/${id}/close-unmet`, b, await consoleTurn(d, kind));
const prove = async (d: TestDevice, id: string, step: string) =>
  expect((await deviceCall(d, "POST", `/jobs/${id}/proofs`, { step, kind: "command", exit_code: 0 })).status).toBe(201);
const settle = async (d: TestDevice, id: string, b: Record<string, unknown>) =>
  expect((await deviceCall(d, "POST", `/jobs/${id}/prs/settle`, b)).status).toBe(200);

/** A review job held by `d` whose PRs all merged. */
async function mergedJob(d: TestDevice, after_merge = ["3"], over: Record<string, unknown> = {}): Promise<string> {
  const id = await buildingJob(d, { after_merge: JSON.stringify(after_merge), ...over });
  const pr = prUrl();
  await review(d, id, pr);
  await prEvent(pr, "closed", true);
  expect((await jobRow(id)).state).toBe("review");
  return id;
}

/** The call is refused with `status` and leaves the job, its log and its events as they were. */
async function refused(id: string, status: number, call: () => Promise<Response>, detail?: RegExp): Promise<void> {
  const state = async () => [await jobRow(id), await countRows("job_progress", "job_id = ?", id), await countRows("events", "subject_id = ?", id)];
  const before = await state();
  const r = await call();
  expect(r.status).toBe(status);
  if (detail) expect(((await r.json()) as { detail: string }).detail).toMatch(detail);
  expect(await state()).toEqual(before);
}

describe("438a609b the owner ends a merged job with items not met", () => {
  it("438a609b a person ends it: done, with the items, the reason and the follow-up kept, and no proof", async () => {
    const d = await makeDevice("work");
    const next = await buildingJob(d, { state: "approved" });
    const id = await mergedJob(d);
    await env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at) VALUES (?, ?, 'q?', ?)").bind(crypto.randomUUID(), id, new Date().toISOString()).run();
    const r = await byPerson(id, body({ follow_up: next }));
    expect(r.status).toBe(200);
    const not_met = { items: ["3"], reason: REASON, follow_up: next, by: expect.stringMatching(/^person:/), at: expect.any(String) };
    const note = `done; not met: 3; follow-up ${next}: ${REASON}`;
    const job = (await r.json()) as { questions: { answer: string | null }[] };
    expect(job).toMatchObject({ state: "done", note, not_met, after_merge: ["3"], lease_expires_at: null });
    expect(job.questions[0].answer).toMatch(/^\(closed/);
    expect(await (await deviceCall(d, "GET", `/jobs/${id}`)).json()).toMatchObject({ state: "done", note, not_met });
    expect(await jobRow(id)).toMatchObject({ claimed_by: null, closed_at: expect.any(String) });
    expect(await countRows("job_proofs", "job_id = ?", id)).toBe(0);
    expect(await countRows("events", "subject_id = ? AND type = 'job.done'", id)).toBe(1);
    expect(await countRows("job_progress", "job_id = ? AND actor LIKE 'person:%' AND text LIKE '%not met: 3%' AND text LIKE ?", id, `%${REASON}%`)).toBe(1);
  });

  it("438a609b the console in an owner turn ends it; without a follow-up it is null; the items' order is free", async () => {
    const d = await makeDevice("work");
    const id = await mergedJob(d, ["2", "3", "done:2"]);
    await prove(d, id, "2");
    const r = await byConsole(d, id, body({ items: ["done:2", "3"] }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ state: "done", note: `done; not met: 3, done:2: ${REASON}`, not_met: { items: ["3", "done:2"], follow_up: null, by: "console:work" } });
  });

  it("438a609b a dropped PR beside a merged one, and a job nobody holds, can be ended", async () => {
    const d = await makeDevice("work");
    const [a, b] = [prUrl(), prUrl()];
    const id = await buildingJob(d, { after_merge: '["3"]' });
    await review(d, id, a, b);
    await settle(d, id, { url: a, state: "merged" });
    await settle(d, id, { url: b, state: "dropped", reason: "not needed" });
    await env.DB.prepare("UPDATE jobs SET claimed_by = NULL WHERE id = ?").bind(id).run();
    expect((await byPerson(id, body())).status).toBe(200);
  });

  it("438a609b other jobs read not_met null", async () => {
    const d = await makeDevice("work");
    expect(await (await deviceCall(d, "GET", `/jobs/${await buildingJob(d)}`)).json()).toMatchObject({ not_met: null });
  });

  it("438a609b a job that is built again after a reopen no longer reads as not met", async () => {
    const d = await makeDevice("work");
    const id = await mergedJob(d);
    expect((await byPerson(id, body())).status).toBe(200);
    const open = prUrl();
    await env.DB.prepare("INSERT INTO job_prs (url, job_id, repo, lane, opened_at, state) VALUES (?, ?, 'o/main', 'work', ?, 'open')").bind(open, id, new Date().toISOString()).run();
    const r = await deviceCall(d, "POST", `/jobs/${id}/reopen`, { reason: "a PR is open", open_prs: [open] });
    expect(await r.json()).toMatchObject({ state: "approved", not_met: null });
  });
});

describe("438a609b refusals change nothing", () => {
  it("438a609b a lane device, a console event turn and another lane's console are 403", async () => {
    const d = await makeDevice("work");
    const other = await makeDevice("personal");
    const id = await mergedJob(d);
    await refused(id, 403, () => deviceCall(d, "POST", `/jobs/${id}/close-unmet`, body()));
    await refused(id, 403, () => byConsole(d, id, body(), "event"));
    await refused(id, 403, () => byConsole(other, id, body()));
  });

  it("438a609b another state, a local-builder job and a PR that is not merged are 409", async () => {
    const d = await makeDevice("work");
    for (const over of [{ state: "building" }, { state: "done" }, { agent: "local-builder" }]) {
      const id = await mergedJob(d);
      await env.DB.prepare(`UPDATE jobs SET ${Object.keys(over)[0]} = ? WHERE id = ?`).bind(Object.values(over)[0], id).run();
      await refused(id, 409, () => byPerson(id, body()));
    }
    const pr = prUrl();
    const open = await buildingJob(d, { after_merge: '["3"]' });
    await review(d, open, pr);
    await refused(open, 409, () => byPerson(open, body()), new RegExp(pr));
  });

  it("438a609b a job without a merged PR is 409", async () => {
    const d = await makeDevice("work");
    const pr = prUrl();
    const dropped = await buildingJob(d, { after_merge: '["3"]' });
    await review(d, dropped, pr);
    await settle(d, dropped, { url: pr, state: "dropped", reason: "not needed" });
    await refused(dropped, 409, () => byPerson(dropped, body()), /merged/);
    const none = await buildingJob(d, { after_merge: '["3"]', state: "review" });
    await refused(none, 409, () => byPerson(none, body()), /merged/);
  });

  it("438a609b items that are not exactly the open ones are 409 and the open ones are named", async () => {
    const d = await makeDevice("work");
    const id = await mergedJob(d, ["2", "3", "done:2"]);
    await prove(d, id, "2");
    for (const items of [["3"], ["2", "3", "done:2"], ["3", "4"], ["2", "3"]]) {
      await refused(id, 409, () => byPerson(id, body({ items })), /\b3, done:2\b/);
    }
  });

  it("438a609b no items, a bad key, no reason, and an unknown or own follow-up are 422", async () => {
    const d = await makeDevice("work");
    const id = await mergedJob(d);
    for (const bad of [{ items: [] }, { items: ["x"] }, { items: undefined }, { reason: "" }, { reason: undefined }, { follow_up: crypto.randomUUID() }, { follow_up: id }, { extra: 1 }]) {
      await refused(id, 422, () => byPerson(id, body(bad)));
    }
  });
});

it("438a609b migration 0072 leaves old jobs with not_met null", async () => {
  const db = env.MIG_DB;
  await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < "0072"));
  await db.prepare("INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at) VALUES ('old', 'work', 'o/r', '.', 't', 'p', 'k', 'done', 'a', 'a')").run();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect(await db.prepare("SELECT state, not_met FROM jobs WHERE id = 'old'").first()).toEqual({ state: "done", not_met: null });
});
