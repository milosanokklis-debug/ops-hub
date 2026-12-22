import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { helpmeeNotice } from "../src/notify";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Job { id: string; state: string; questions: { id: string; answer: string | null; answered_by: string | null }[] }

const IMAGES = "\n[image:3f1c2b1a-0000-4000-8000-000000000001]\n[image:3f1c2b1a-0000-4000-8000-000000000002]";
const DIRECTION = `ART DIRECTION (round 1): Which look for the new home page?\nA: calm paper\nB: bold poster${IMAGES}`;
const HELP = 'HELPMEE (art direction images): the upload failed. Answer "done" when it is fixed.';
const post = (d: TestDevice, path: string, b?: unknown) => deviceCall(d, "POST", path, b);
const answer = (d: TestDevice, qid: string) => post(d, `/questions/${qid}/answer`, { answer: "Pick A" });
const readJob = async (id: string) => (await (await personCall("GET", `/jobs/${id}`)).json()) as Job;

async function qualifying(d: TestDevice): Promise<Job> {
  const n = crypto.randomUUID();
  const j = (await (await personCall("POST", "/jobs", {
    lane: d.lane, repo: "owner/art", path: `src/${n}`, title: "New page", prompt: "Build it", idempotency_key: n, flow: "v3",
  })).json()) as Job;
  expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
  expect((await post(d, "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return j;
}

async function asked(d: TestDevice, text: string): Promise<{ id: string; qid: string }> {
  const { id } = await qualifying(d);
  const r = await post(d, `/queue/${id}/ask`, { text });
  expect(r.status).toBe(200);
  return { id, qid: ((await r.json()) as Job).questions[0].id };
}

async function expectRefused(d: TestDevice, id: string, qid: string) {
  const r = await answer(d, qid);
  expect(r.status).toBe(403);
  expect(((await r.json()) as { error: string }).error).toBe("forbidden");
  expect((await readJob(id)).questions.find((q) => q.id === qid)).toMatchObject({ answer: null });
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM kv WHERE key = 'settings'").run();
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
});

describe("only the owner answers an art-direction question", () => {
  for (const [name, text] of [["ART DIRECTION", DIRECTION], ["HELPMEE (art direction images)", HELP]]) {
    it(`${name}: a lane device gets 403 and the question stays open, with the lane switch on too`, async () => {
      const d = await makeDevice("personal");
      const { id, qid } = await asked(d, text);
      await expectRefused(d, id, qid);
      await personCall("PUT", "/settings", { device_answer_personal: true });
      await expectRefused(d, id, qid);
    });
  }

  it("a building job's art-direction question is refused too, with the switch on", async () => {
    await personCall("PUT", "/settings", { device_answer_personal: true });
    const d = await makeDevice("personal");
    const { id } = await qualifying(d);
    const handoff = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
    expect((await post(d, `/queue/${id}/qualify`, handoff)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${id}/approve`, {})).status).toBe(200);
    expect((await post(d, "/queue/claim", { stage: "approved" })).status).toBe(200);
    const job = (await (await post(d, `/queue/${id}/ask`, { text: DIRECTION, audience: "owner" })).json()) as Job;
    await expectRefused(d, id, job.questions[0].id);
  });

  it("a person answers it, and a device is then told it is already answered", async () => {
    const d = await makeDevice("personal");
    const { qid } = await asked(d, DIRECTION);
    const r = await personCall("POST", `/questions/${qid}/answer`, { answer: "Pick A" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).questions[0]).toMatchObject({ answer: "Pick A", answered_by: "person:owner@example.edu" });
    expect((await answer(d, qid)).status).toBe(422);
  });
});

describe("a notification shows no image markers", () => {
  it("drops the image lines at the end of the reason and keeps the text", () => {
    expect(helpmeeNotice("personal", "j1", `ART DIRECTION (round 1): Which look?${IMAGES}`).body).toBe("ART DIRECTION (round 1): Which look?");
  });

  it("leaves a reason without image lines alone", () => {
    expect(helpmeeNotice("personal", "j1", "Pay for the pro plan?").body).toBe("Pay for the pro plan?");
  });
});
