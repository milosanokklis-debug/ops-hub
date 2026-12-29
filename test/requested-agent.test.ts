import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
const KEYS_BEFORE = ["agent", "attempts", "auditor", "branch", "brief", "chat", "created_by", "decision_note", "drive", "estimate", "flags", "flow", "handoff", "handoff_at", "id", "idempotency_key", "infra_estimate", "infra_review", "lane", "last_activity_at", "lease_expires_at", "merge_allowed_at", "merge_allowed_by", "mode", "note", "path", "pr_url", "pr_urls", "progress", "project_id", "project_role", "prompt", "questions", "reasoning", "related_repos", "repo", "repos", "scheduled", "section_key", "session_ref", "state", "test_target", "tier", "title"];
let seq = 0;
const input = (extra: object = {}) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/ra", path: `src/${n}`, title: "t", prompt: "p", idempotency_key: `ra-${n}`, flow: "v3", ...extra };
};
const json = async (r: Response) => (await r.json()) as Record<string, unknown> & { id: string };

beforeEach(() => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run());

async function qualifying(d: TestDevice, extra: object = {}): Promise<string> {
  const { id } = await json(await personCall("POST", "/jobs", input(extra)));
  await personCall("POST", `/jobs/${id}/submit`);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return id;
}

describe("requested_agent", () => {
  it("create stores it; GET /jobs/:id, the list and /console/jobs read it", async () => {
    const created = await json(await personCall("POST", "/jobs", input({ requested_agent: "ui-tokens" })));
    expect(created.requested_agent).toBe("ui-tokens");
    expect((await json(await personCall("GET", `/jobs/${created.id}`))).requested_agent).toBe("ui-tokens");
    const list = (await (await personCall("GET", "/jobs")).json()) as { id: string; requested_agent: string }[];
    expect(list.find((j) => j.id === created.id)?.requested_agent).toBe("ui-tokens");

    const d = await makeDevice("work");
    const t = await consoleTurn(d);
    const viaConsole = await json(await consoleCall(d, "POST", "/console/jobs", input({ requested_agent: "ui-qa" }), t));
    expect(viaConsole.requested_agent).toBe("ui-qa");
    expect((await json(await consoleCall(d, "GET", `/console/jobs/${viaConsole.id}`, undefined, t))).requested_agent).toBe("ui-qa");
  });

  it("no field reads null", async () => {
    expect((await json(await personCall("POST", "/jobs", input()))).requested_agent).toBeNull();
  });

  it("an unknown agent, or requested_agent on a v1 job, is 422 bad_body", async () => {
    for (const b of [input({ requested_agent: "nope" }), input({ requested_agent: "ui-tokens", flow: "v1" })]) {
      const r = await personCall("POST", "/jobs", b);
      expect(r.status).toBe(422);
      expect((await json(r)).error).toBe("bad_body");
    }
  });

  it("qualify with another agent is 422 agent_mismatch and stores nothing; the same agent or none set qualifies", async () => {
    const d = await makeDevice("work");
    const id = await qualifying(d, { requested_agent: "ui-layout" });
    const r = await deviceCall(d, "POST", `/queue/${id}/qualify`, QUALIFY);
    expect(r.status).toBe(422);
    const body = await json(r);
    expect(body.error).toBe("agent_mismatch");
    expect(JSON.stringify(body)).toContain("ui-layout");
    const row = await env.DB.prepare("SELECT state, handoff FROM jobs WHERE id = ?").bind(id).first<{ state: string; handoff: string | null }>();
    expect(row?.state).toBe("qualifying");
    expect(row?.handoff ?? null).toBeNull();
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, agent: "ui-layout" })).status).toBe(200);
    expect((await json(await personCall("GET", `/jobs/${id}`))).state).toBe("awaiting_approval");
    expect((await deviceCall(d, "POST", `/queue/${await qualifying(d)}/qualify`, { ...QUALIFY, agent: "ui-qa" })).status).toBe(200);
  });

  it("old bodies unchanged: same statuses, the job reads gain only the later fields, requested_agent: null", async () => {
    const d = await makeDevice("work");
    const t = await consoleTurn(d);
    const a = await personCall("POST", "/jobs", input());
    const b = await consoleCall(d, "POST", "/console/jobs", input(), t);
    expect([a.status, b.status]).toEqual([201, 201]);
    const ja = await json(a);
    const jb = await json(b);
    expect([ja.requested_agent, jb.requested_agent]).toEqual([null, null]);
    const read = await json(await personCall("GET", `/jobs/${ja.id}`));
    for (const j of [ja, jb, read]) expect(Object.keys(j).sort()).toEqual([...KEYS_BEFORE, "requested_agent", "created_at", "after_merge", "not_met", "priority", "board_id", "queue_priority", "queue_restarted", "waiting_since"].sort());
    const q = await deviceCall(d, "POST", `/queue/${await qualifying(d)}/qualify`, QUALIFY);
    expect(q.status).toBe(200);
    expect(Object.keys(await json(q)).sort()).toEqual([...KEYS_BEFORE, "requested_agent", "created_at", "after_merge", "not_met", "priority", "board_id", "queue_priority", "queue_restarted", "waiting_since"].sort());
  });
});
