import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";
import { consoleCall, consoleTurn } from "./console-helpers";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

// v3.62: the owner approves the latest stored handoff from qualifying or needs_answers too, ending the Qualifier's run.
interface Job {
  id: string; state: string; attempts: number;
  questions: { id: string; answer: string | null }[];
}
let seq = 0;
const body = () => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/anytime", path: `src/${n}`, title: "Anytime", prompt: "p", idempotency_key: `anytime-${n}` };
};
/** A PLAN job as a talk, plan or audit job is; the API makes a job without a talk agent only in AUTO. */
const newJob = async (drive: "plan" | "auto"): Promise<Job> => {
  const j = (await (await personCall("POST", "/jobs", body())).json()) as Job;
  await env.DB.prepare("UPDATE jobs SET drive = ? WHERE id = ?").bind(drive, j.id).run();
  return j;
};
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "opus", mode: "light", reasoning: "Small." };
const post = (d: TestDevice, path: string, b?: unknown) => deviceCall(d, "POST", path, b);
const getJob = async (id: string) => (await (await personCall("GET", `/jobs/${id}`)).json()) as Job;
const holder = (id: string) => env.DB.prepare("SELECT claimed_by, lease_expires_at FROM jobs WHERE id = ?").bind(id).first();
const approve = (id: string) => personCall("POST", `/jobs/${id}/approve`, {});
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;

/** A job claimed by Qualifier d, qualified once and sent back by an owner chat message (qualifying, handoff stored). */
async function sentBack(d: TestDevice, drive: "plan" | "auto" = "plan"): Promise<Job> {
  const j = await newJob(drive);
  expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
  expect((await post(d, "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  expect((await post(d, `/queue/${j.id}/qualify`, QUALIFY)).status).toBe(200);
  const back = drive === "plan" ? await personCall("POST", `/jobs/${j.id}/chat`, { text: "split it" }) : await personCall("POST", `/jobs/${j.id}/reject`, { note: "split it" });
  expect(back.status).toBeLessThan(300);
  return j;
}

/** The job claimed again by d (a live Qualifier lease), with the owner's chat read. */
async function reclaimed(d: TestDevice, id: string): Promise<void> {
  expect((await post(d, "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  expect((await holder(id))?.claimed_by).not.toBeNull();
  await env.DB.prepare("UPDATE jobs SET chat_read_seq = (SELECT COALESCE(MAX(seq), 0) FROM job_messages WHERE job_id = ?) WHERE id = ?").bind(id, id).run();
}

let d: TestDevice;
beforeEach(async () => {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
  d = await makeDevice("work");
});

describe("v3.62 the owner approves a stored handoff any time", () => {
  it("(a) a qualifying PLAN job with a live Qualifier lease is approved and the lease is cleared", async () => {
    const j = await sentBack(d);
    await reclaimed(d, j.id);
    const r = await approve(j.id);
    expect(r.status).toBe(200);
    expect(await getJob(j.id)).toMatchObject({ state: "approved", attempts: 0 });
    expect(await holder(j.id)).toEqual({ claimed_by: null, lease_expires_at: null });
  });

  it("(b) a needs_answers job is approved and its open owner question is closed", async () => {
    const j = await sentBack(d);
    await reclaimed(d, j.id);
    expect((await post(d, `/queue/${j.id}/ask`, { text: "D1 or KV?" })).status).toBe(200);
    expect((await getJob(j.id)).state).toBe("needs_answers");
    expect((await approve(j.id)).status).toBe(200);
    const got = await getJob(j.id);
    expect(got.state).toBe("approved");
    expect(got.questions.every((q) => q.answer === "(closed: the owner approved the handoff)")).toBe(true);
    expect(got.questions.length).toBe(1);
  });

  it("(c) an unread owner chat message does not block it", async () => {
    const j = await sentBack(d);
    expect((await personCall("POST", `/jobs/${j.id}/chat`, { text: "one more thing" })).status).toBe(201);
    expect((await approve(j.id)).status).toBe(200);
    expect((await getJob(j.id)).state).toBe("approved");
  });

  it("(d) a qualifying job with no stored handoff is 409 bad_state", async () => {
    const j = await newJob("plan");
    expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
    await env.DB.prepare("UPDATE jobs SET agent = 'ops-builder', tier = 'opus', mode = 'light' WHERE id = ?").bind(j.id).run();
    const r = await approve(j.id);
    expect(r.status).toBe(409);
    expect(await errorOf(r)).toBe("bad_state");
    expect((await getJob(j.id)).state).toBe("qualifying");
  });

  it("(e) a device or a console on a qualifying job keeps today's rule", async () => {
    const plan = await sentBack(d);
    expect((await post(d, `/jobs/${plan.id}/approve`, {})).status).toBe(403);
    expect((await getJob(plan.id)).state).toBe("qualifying");
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(plan.id).run();
    const auto = await sentBack(d, "auto");
    const dev = await post(d, `/jobs/${auto.id}/approve`, {});
    expect([403, 409]).toContain(dev.status);
    const t = await consoleTurn(d, "owner");
    const con = await consoleCall(d, "POST", `/console/jobs/${auto.id}/approve`, {}, t);
    expect(con.status).toBe(409);
    expect(await errorOf(con)).toBe("bad_state");
    expect((await getJob(auto.id)).state).toBe("qualifying");
  });

  it("(f) a late qualify from the old holder is refused", async () => {
    const j = await sentBack(d);
    await reclaimed(d, j.id);
    expect((await approve(j.id)).status).toBe(200);
    const late = await post(d, `/queue/${j.id}/qualify`, { ...QUALIFY, handoff: "# Half-made" });
    expect(late.status).toBe(409);
    const row = await env.DB.prepare("SELECT state, handoff FROM jobs WHERE id = ?").bind(j.id).first<{ state: string; handoff: string }>();
    expect(row).toEqual({ state: "approved", handoff: "# Handoff" });
  });
});

describe("contract v3.62 (approve any time after the first handoff)", () => {
  it("documents the person-only rule, the cleared lease and the closed questions", () => {
    const at = contract.indexOf("## Contract v3.62: approve any time after the first handoff");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.61"));
    const v362 = contract.slice(at);
    for (const s of ["`qualifying`", "`needs_answers`", "`lease_expires_at`", "owner questions", "`awaiting_approval` only", "`lease_lost`"]) expect(v362, s).toContain(s);
    expect(contract).toMatch(/\| POST \/jobs\/:id\/approve \| .* \| v3\.62 \|/);
  });
});
