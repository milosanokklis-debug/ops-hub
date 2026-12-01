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
  const r = await personCall("POST", "/jobs", { lane: "work", repo: "owner/jm", path: `src/${n}`, title: "t", prompt: "p", idempotency_key: `jm-${n}`, flow: "v3" });
  const { id } = (await r.json()) as { id: string };
  expect((await personCall("POST", `/jobs/${id}/submit`)).status).toBe(200);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return id;
}

describe("job mode", () => {
  it("AC-2.1 qualify refuses an unknown mode, naming light and critical; a missing mode stores light", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    for (const b of [{ ...QUALIFY, mode: "heavy" }, { ...QUALIFY, mode: "" }, { ...QUALIFY, mode: null }]) {
      const r = await post(d, id, "qualify", b);
      expect(r.status).toBe(422);
      expect(JSON.stringify(await r.json())).toContain("light, critical");
    }
    expect(await stateOf(id)).toBe("qualifying");
    const { mode: _m, ...noMode } = QUALIFY;
    const ok = await post(d, id, "qualify", noMode);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { mode: string }).mode).toBe("light");
  });

  it("AC-2.2 qualify stores light or critical and the job JSON returns it", async () => {
    const d = await makeDevice("work");
    for (const mode of ["light", "critical"]) {
      const id = await held(d);
      const q = await post(d, id, "qualify", { ...QUALIFY, mode });
      expect(q.status).toBe(200);
      expect(((await q.json()) as { mode: string }).mode).toBe(mode);
      const person = (await (await personCall("GET", `/jobs/${id}`)).json()) as { mode: string; agent: string; tier: string };
      expect({ mode: person.mode, agent: person.agent, tier: person.tier }).toEqual({ mode, agent: "ops-builder", tier: "sonnet" });
      const dev = (await (await deviceCall(d, "GET", `/jobs/${id}`)).json()) as { mode: string };
      expect(dev.mode).toBe(mode);
    }
  });

  it("AC-2.3 a job without a mode cannot be approved", async () => {
    const d = await makeDevice("work");
    for (const val of [null, ""]) {
      const id = await held(d);
      expect((await post(d, id, "qualify", QUALIFY)).status).toBe(200);
      await env.DB.prepare("UPDATE jobs SET mode = ? WHERE id = ?").bind(val, id).run();
      expect((await personCall("POST", `/jobs/${id}/approve`, {})).status).toBe(409);
      expect(await stateOf(id)).toBe("awaiting_approval");
    }
  });

  it("AC-2.4 an approved job without a mode is not claimed", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    expect((await post(d, id, "qualify", QUALIFY)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${id}/approve`, {})).status).toBe(200);
    await env.DB.prepare("UPDATE jobs SET mode = NULL WHERE id = ?").bind(id).run();
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(204);
    expect(await stateOf(id)).toBe("approved");
    await env.DB.prepare("UPDATE jobs SET mode = 'light' WHERE id = ?").bind(id).run();
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(200);
  });
});
