import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Job { id: string; state: string; mode: string | null; progress: { text: string; actor: string }[] }

const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
let seq = 0;
const post = (d: TestDevice, id: string, op: string, b?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, b);
const modeOf = async (id: string) => (await env.DB.prepare("SELECT mode FROM jobs WHERE id = ?").bind(id).first<{ mode: string }>())!.mode;

beforeEach(() => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run());

/** A building job (mode as given at qualify) held by device d. */
async function building(d: TestDevice, mode = "light"): Promise<Job> {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  const j = (await (await personCall("POST", "/jobs", { lane: "work", repo: "owner/rm", path: `src/${n}`, title: "t", prompt: "p", idempotency_key: `rm-${n}`, flow: "v3" })).json()) as Job;
  await personCall("POST", `/jobs/${j.id}/submit`);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  expect((await post(d, j.id, "qualify", { ...QUALIFY, mode })).status).toBe(200);
  await personCall("POST", `/jobs/${j.id}/approve`, {});
  const r = await deviceCall(d, "POST", "/queue/claim", { stage: "approved" });
  expect(r.status).toBe(200);
  return (await r.json()) as Job;
}

describe("raise job mode", () => {
  it("AC-3.1 the holder raises light to critical; the reason lands in the progress log", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    const r = await post(d, b.id, "mode", { mode: "critical", reason: "touches the deploy guard" });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Job;
    expect(j.mode).toBe("critical");
    expect(j.progress.map((e) => e.text).join("\n")).toContain("touches the deploy guard");
    expect(j.progress.at(-1)!.actor).toBe(`device:${d.id}`);
    expect(await modeOf(b.id)).toBe("critical");
  });

  it("AC-3.2 lowering is refused, and a job already critical stays critical", async () => {
    const d = await makeDevice("work");
    const crit = await building(d, "critical");
    const r = await post(d, crit.id, "mode", { mode: "light", reason: "too slow" });
    expect(r.status).toBe(409);
    expect(await modeOf(crit.id)).toBe("critical");
    const light = await building(d, "light");
    expect((await post(d, light.id, "mode", { mode: "light", reason: "same" })).status).toBe(409);
    expect(await modeOf(light.id)).toBe("light");
    const n = await env.DB.prepare("SELECT count(*) AS n FROM job_progress WHERE job_id IN (?, ?)").bind(crit.id, light.id).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("AC-3.3 only the holder raises; bad bodies are 422; nothing changes on a refusal", async () => {
    const d = await makeDevice("work");
    const other = await makeDevice("work");
    const personal = await makeDevice("personal");
    const b = await building(d);
    expect((await post(other, b.id, "mode", { mode: "critical", reason: "r" })).status).toBe(409);
    expect((await post(personal, b.id, "mode", { mode: "critical", reason: "r" })).status).toBe(403);
    for (const bad of [{ mode: "critical" }, { mode: "critical", reason: "" }, { mode: "heavy", reason: "r" }, { reason: "r" }, { mode: "critical", reason: "r", extra: 1 }]) {
      expect((await post(d, b.id, "mode", bad)).status).toBe(422);
    }
    await env.DB.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), b.id).run();
    expect((await post(d, b.id, "mode", { mode: "critical", reason: "late" })).status).toBe(409);
    expect(await modeOf(b.id)).toBe("light");
    const n = await env.DB.prepare("SELECT count(*) AS n FROM job_progress WHERE job_id = ?").bind(b.id).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("AC-3.4 a raise writes the event job.mode", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    expect((await post(d, b.id, "mode", { mode: "critical", reason: "r" })).status).toBe(200);
    const n = await env.DB.prepare("SELECT count(*) AS n FROM events WHERE type = 'job.mode' AND subject_id = ?").bind(b.id).first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("AC-3.5 only a building v3 job can be raised; other held states are refused", async () => {
    const d = await makeDevice("work");
    for (const state of ["running", "review"]) {
      const b = await building(d);
      await env.DB.prepare("UPDATE jobs SET state = ? WHERE id = ?").bind(state, b.id).run();
      expect((await post(d, b.id, "mode", { mode: "critical", reason: "r" })).status).toBe(409);
      expect(await modeOf(b.id)).toBe("light");
    }
  });

  it("AC-3.6 two raises at once change the job once: one 200, one 409, one event", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    const rs = await Promise.all([post(d, b.id, "mode", { mode: "critical", reason: "a" }), post(d, b.id, "mode", { mode: "critical", reason: "b" })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    const ev = await env.DB.prepare("SELECT count(*) AS n FROM events WHERE type = 'job.mode' AND subject_id = ?").bind(b.id).first<{ n: number }>();
    const pr = await env.DB.prepare("SELECT count(*) AS n FROM job_progress WHERE job_id = ?").bind(b.id).first<{ n: number }>();
    expect([ev?.n, pr?.n]).toEqual([1, 1]);
  });
});
