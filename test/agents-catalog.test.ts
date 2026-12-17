import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const ELEVEN = ["ops-builder", "ui-builder", "local-builder", "ui-forge", "agent-researcher", "agent-maker", "ui-tokens", "ui-components", "ui-layout", "ui-state", "ui-qa"];
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
let seq = 0;

beforeEach(() => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run());

async function held(d: TestDevice): Promise<string> {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  const r = await personCall("POST", "/jobs", { lane: "work", repo: "owner/ac", path: `src/${n}`, title: "t", prompt: "p", idempotency_key: `ac-${n}`, flow: "v3" });
  const { id } = (await r.json()) as { id: string };
  await personCall("POST", `/jobs/${id}/submit`);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return id;
}

describe("agent catalog", () => {
  it("qualify accepts each new agent and the job reads it", async () => {
    const d = await makeDevice("work");
    for (const agent of ELEVEN.slice(4)) {
      const id = await held(d);
      expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, agent })).status).toBe(200);
      expect(((await (await personCall("GET", `/jobs/${id}`)).json()) as { agent: string }).agent).toBe(agent);
    }
  });

  it("qualify with an unknown agent lists all eleven", async () => {
    const d = await makeDevice("work");
    const r = await deviceCall(d, "POST", `/queue/${await held(d)}/qualify`, { ...QUALIFY, agent: "builder" });
    expect(r.status).toBe(422);
    expect(JSON.stringify(await r.json())).toContain(ELEVEN.join(", "));
  });

  it("GET /agents returns the agents and the deprecated list; unauthenticated is 401", async () => {
    const d = await makeDevice("work");
    for (const r of [await personCall("GET", "/agents"), await deviceCall(d, "GET", "/agents")]) {
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ agents: ELEVEN, deprecated: ["ui-builder", "ui-forge"] });
    }
    expect((await personCall("GET", "/agents", undefined, null)).status).toBe(401);
  });
});
