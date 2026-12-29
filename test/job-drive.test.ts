import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

// v3.25: a job's drive (plan | auto).
interface Job { id: string; state: string; drive: string; merge_allowed_at: string | null; merge_allowed_by: string | null; progress: { actor: string; text: string }[] }

let seq = 0;
const body = (extra: Record<string, unknown> = {}) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/drive", path: `src/${n}`, title: "Drive", prompt: "p", idempotency_key: `drive-${n}`, ...extra };
};
const create = async (extra?: Record<string, unknown>) => (await (await personCall("POST", "/jobs", body(extra))).json()) as Job;
/** A PLAN job as it was created before v3.120. */
const plan = async () => {
  const j = await create();
  await env.DB.prepare("UPDATE jobs SET drive = 'plan' WHERE id = ?").bind(j.id).run();
  return j;
};
const setState = (id: string, state: string) => env.DB.prepare("UPDATE jobs SET state = ? WHERE id = ?").bind(state, id).run();
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;

let w: TestDevice;
beforeEach(async () => { w = await makeDevice("work"); });

describe("v3.25 job drive", () => {
  const TALK = ["ui-tokens", "ui-components", "ui-layout", "ui-state", "ui-qa"];
  const refused = async (r: Response) => {
    expect(r.status).toBe(422);
    const e = (await r.json()) as { error: string; detail: string };
    expect(e.error).toBe("bad_body");
    expect(e.detail).toContain("AUTO");
  };

  it("AC-1.1 a job is AUTO unless it talks to a UI agent, where plan is accepted", async () => {
    expect(await create()).toMatchObject({ drive: "auto", merge_allowed_at: null, merge_allowed_by: null });
    expect((await create({ drive: "auto" })).drive).toBe("auto");
    for (const agent of TALK) {
      const p = await create({ drive: "plan", requested_agent: agent });
      expect(p.drive, agent).toBe("plan");
      expect(((await (await personCall("GET", `/jobs/${p.id}`)).json()) as Job).drive).toBe("plan");
    }
  });

  it("drive plan without a talk agent is 422 for a person, a device and the console, and makes no job", async () => {
    const t = await consoleTurn(w, "owner");
    for (const extra of [{}, { requested_agent: "ops-builder" }]) {
      const b = body({ drive: "plan", ...extra });
      await refused(await personCall("POST", "/jobs", b));
      await refused(await deviceCall(w, "POST", "/jobs", b));
      await refused(await consoleCall(w, "POST", "/console/jobs", b, t));
      expect(await env.DB.prepare("SELECT 1 FROM jobs WHERE idempotency_key = ?").bind(b.idempotency_key).first()).toBeNull();
    }
  });

  it("an existing job cannot be made PLAN, in any state, by a person or the console", async () => {
    const own = await consoleTurn(w, "owner");
    for (const state of ["draft", "qualifying", "needs_answers", "awaiting_approval"]) {
      const j = await create();
      await setState(j.id, state);
      await refused(await personCall("POST", `/jobs/${j.id}/drive`, { drive: "plan" }));
      await refused(await consoleCall(w, "POST", `/console/jobs/${j.id}/drive`, { drive: "plan" }, own));
      expect(((await (await personCall("GET", `/jobs/${j.id}`)).json()) as Job).drive).toBe("auto");
    }
  });

  it("AC-1.1 an unknown drive is 422 bad_body", async () => {
    const r = await personCall("POST", "/jobs", body({ drive: "x" }));
    expect(r.status).toBe(422);
    expect(await errorOf(r)).toBe("bad_body");
  });

  it("AC-1.1 a device and the console create a talk job with a drive too", async () => {
    const talk = () => body({ drive: "plan", requested_agent: "ui-qa" });
    expect(((await (await deviceCall(w, "POST", "/jobs", talk())).json()) as Job).drive).toBe("plan");
    const t = await consoleTurn(w, "owner");
    expect(((await (await consoleCall(w, "POST", "/console/jobs", talk(), t)).json()) as Job).drive).toBe("plan");
  });

  it("AC-1.2 a person takes a PLAN job to AUTO in the allowed states, with an audit entry", async () => {
    for (const state of ["draft", "qualifying", "needs_answers", "awaiting_approval"]) {
      const j = await plan();
      await setState(j.id, state);
      const r = await personCall("POST", `/jobs/${j.id}/drive`, { drive: "auto" });
      expect(r.status, state).toBe(200);
      const got = (await r.json()) as Job;
      expect(got.drive).toBe("auto");
      expect(got.progress.some((e) => e.text === "drive set to auto by person:owner@example.edu")).toBe(true);
      const ev = await env.DB.prepare("SELECT 1 FROM events WHERE type = 'job.drive' AND subject_id = ?").bind(j.id).first();
      expect(ev).not.toBeNull();
    }
  });

  it("AC-1.2 a drive change after approval is 409 bad_state and changes nothing", async () => {
    for (const state of ["approved", "building", "review", "done"]) {
      const j = await plan();
      await setState(j.id, state);
      const r = await personCall("POST", `/jobs/${j.id}/drive`, { drive: "auto" });
      expect(r.status, state).toBe(409);
      expect(await errorOf(r)).toBe("bad_state");
      expect(((await (await personCall("GET", `/jobs/${j.id}`)).json()) as Job).drive).toBe("plan");
    }
  });

  it("AC-1.2 a bad drive value is 422", async () => {
    const j = await create();
    expect((await personCall("POST", `/jobs/${j.id}/drive`, { drive: "x" })).status).toBe(422);
  });

  it("AC-1.2 a lane device cannot change the drive (person route only)", async () => {
    const j = await create();
    expect((await deviceCall(w, "POST", `/jobs/${j.id}/drive`, { drive: "auto" })).status).toBe(404);
  });

  it("AC-1.2 the console takes a job to AUTO in an owner turn; an event turn is 403", async () => {
    const j = await plan();
    const ev = await consoleTurn(w, "event");
    const r = await consoleCall(w, "POST", `/console/jobs/${j.id}/drive`, { drive: "auto" }, ev);
    expect(r.status).toBe(403);
    expect(await errorOf(r)).toBe("forbidden");
    expect(((await (await personCall("GET", `/jobs/${j.id}`)).json()) as Job).drive).toBe("plan");
    const own = await consoleTurn(w, "owner");
    const ok = await consoleCall(w, "POST", `/console/jobs/${j.id}/drive`, { drive: "auto" }, own);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Job).drive).toBe("auto");
  });
});
