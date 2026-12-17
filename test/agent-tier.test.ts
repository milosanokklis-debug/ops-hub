import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
let seq = 0;

beforeEach(() => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run());

const post = (d: TestDevice, id: string, op: string, b?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, b);
const stateOf = async (id: string) => (await env.DB.prepare("SELECT state FROM jobs WHERE id = ?").bind(id).first<{ state: string }>())!.state;

/** A v3 job held in qualifying by device d. */
async function held(d: TestDevice): Promise<string> {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  const r = await personCall("POST", "/jobs", { lane: "work", repo: "owner/at", path: `src/${n}`, title: "t", prompt: "p", idempotency_key: `at-${n}`, flow: "v3" });
  const { id } = (await r.json()) as { id: string };
  expect((await personCall("POST", `/jobs/${id}/submit`)).status).toBe(200);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return id;
}

describe("job agent and tier", () => {
  it("AC-1.1 qualify refuses a missing or unknown agent (incl. legacy builder), naming the allowed ones", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    const { agent: _a, ...noAgent } = QUALIFY;
    for (const b of [noAgent, { ...QUALIFY, agent: "builder" }, { ...QUALIFY, agent: "wizard" }, { ...QUALIFY, agent: "" }]) {
      const r = await post(d, id, "qualify", b);
      expect(r.status).toBe(422);
      const msg = JSON.stringify(await r.json());
      expect(msg).toContain("ops-builder, ui-builder, local-builder, ui-forge, agent-researcher, agent-maker, ui-tokens, ui-components, ui-layout, ui-state, ui-qa");
    }
    expect(await stateOf(id)).toBe("qualifying");
    for (const agent of ["ops-builder", "ui-builder", "local-builder", "ui-forge"]) {
      const id2 = await held(d);
      expect((await post(d, id2, "qualify", { ...QUALIFY, agent })).status).toBe(200);
    }
  });

  it("AC-1.2 qualify refuses a missing or unknown tier, naming opus and sonnet", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    const { tier: _t, ...noTier } = QUALIFY;
    for (const b of [noTier, { ...QUALIFY, tier: "haiku" }]) {
      const r = await post(d, id, "qualify", b);
      expect(r.status).toBe(422);
      expect(JSON.stringify(await r.json())).toContain("opus, sonnet");
    }
    expect(await stateOf(id)).toBe("qualifying");
  });

  it("AC-1.3 a job without agent or tier cannot be approved", async () => {
    const d = await makeDevice("work");
    for (const [col, val] of [["agent", null], ["agent", ""], ["tier", null]] as const) {
      const id = await held(d);
      expect((await post(d, id, "qualify", QUALIFY)).status).toBe(200);
      await env.DB.prepare(`UPDATE jobs SET ${col} = ? WHERE id = ?`).bind(val, id).run();
      const r = await personCall("POST", `/jobs/${id}/approve`, {});
      expect(r.status).toBe(409);
      expect(await stateOf(id)).toBe("awaiting_approval");
    }
  });

  it("AC-1.4 an approved job without agent or tier is not claimed", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    expect((await post(d, id, "qualify", QUALIFY)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${id}/approve`, {})).status).toBe(200);
    await env.DB.prepare("UPDATE jobs SET tier = NULL WHERE id = ?").bind(id).run();
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(204);
    expect(await stateOf(id)).toBe("approved");
    await env.DB.prepare("UPDATE jobs SET tier = 'sonnet' WHERE id = ?").bind(id).run();
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(200);
  });

  it("v3.58 an approved job without a repo is not claimed", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    expect((await post(d, id, "qualify", QUALIFY)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${id}/approve`, {})).status).toBe(200);
    await env.DB.prepare("UPDATE jobs SET repo = '' WHERE id = ?").bind(id).run();
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(204);
    expect(await stateOf(id)).toBe("approved");
  });
});
