import { describe, expect, it } from "vitest";
import { call, personCall } from "./helpers";
import { callWith } from "./loop-helpers";

const PERSONAL = "test-mcp-personal";
const WORK = "test-mcp-work";

let id = 0;
function rpc(method: string, params?: unknown, o: { token?: string | null; path?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const token = o.token === undefined ? PERSONAL : o.token;
  if (token && !o.path) headers.authorization = `Bearer ${token}`;
  return new Request(`https://hub.test${o.path ?? "/p/mcp"}`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, ...(params === undefined ? {} : { params }) }) });
}

async function result(req: Request) {
  const r = await call(req);
  expect(r.status).toBe(200);
  const b = (await r.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
  return b;
}

async function tool(name: string, args: Record<string, unknown>, token = PERSONAL) {
  const b = await result(rpc("tools/call", { name, arguments: args }, { token }));
  const res = b.result as { content: { type: string; text: string }[]; isError?: boolean };
  return { isError: !!res.isError, data: JSON.parse(res.content[0].text) as unknown, text: res.content[0].text };
}

async function upsert(lane: string, title: string) {
  const body = { source: "manual", source_id: crypto.randomUUID(), lane, kind: "homework", title, url: null, due_at: null, estimate_min: 30, status: "open", important: false, meta: {} };
  return (await (await personCall("POST", "/tasks/upsert", body)).json()) as { id: string };
}

describe("MCP endpoint", () => {
  it("AC-11.1 initialize then tools/list lists the task and job tools (no create_job)", async () => {
    const init = await result(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }));
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ops-hub" } });
    const note = await call(new Request("https://hub.test/p/mcp", { method: "POST", headers: { authorization: `Bearer ${PERSONAL}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }));
    expect(note.status).toBe(202);
    const list = await result(rpc("tools/list"));
    const names = ((list.result as { tools: { name: string; inputSchema: { type: string } }[] }).tools).map((t) => t.name).sort();
    expect(names).toEqual(["answer_question", "list_jobs", "list_tasks", "patch_task", "quick", "task_progress"]);
    expect(((list.result as { tools: { inputSchema: { type: string } }[] }).tools).every((t) => t.inputSchema.type === "object")).toBe(true);
    expect((await result(rpc("ping"))).result).toEqual({});
    expect((await result(rpc("nope/method"))).error?.code).toBe(-32601);
    // The path form works for clients that only take a URL.
    expect((await result(rpc("tools/list", undefined, { token: null, path: `/p/mcp/${PERSONAL}` }))).result).toBeTruthy();
  });

  it("AC-11.2 tools stay in the token's lane", async () => {
    const mine = await upsert("personal", "Personal essay");
    const theirs = await upsert("work", "Work report");
    const list = await tool("list_tasks", { status: "open" });
    expect(list.isError).toBe(false);
    const ids = (list.data as { id: string; lane: string }[]).map((t) => t.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);
    expect((list.data as { lane: string }[]).every((t) => t.lane === "personal")).toBe(true);

    const p = await tool("task_progress", { task_id: mine.id, answer: "partly", minutes_left: 10 });
    expect(p.isError).toBe(false);
    expect(p.data).toMatchObject({ id: mine.id, status: "in_progress", estimate_min: 10 });
    expect((await tool("patch_task", { task_id: theirs.id, status: "done" })).isError).toBe(true);
    expect((await tool("task_progress", { task_id: theirs.id, answer: "done" })).isError).toBe(true);
    expect((await tool("patch_task", { task_id: mine.id, status: "nonsense" })).isError).toBe(true);
    const q = await tool("quick", { which: "due" });
    expect(q.isError).toBe(false);
    expect(typeof (q.data as { text: string }).text).toBe("string");

    // A work job's question cannot be answered with the personal token.
    const key = crypto.randomUUID();
    const job = (await (await personCall("POST", "/jobs", { lane: "work", repo: `o/r-${key}`, path: ".", title: "J", prompt: "p", idempotency_key: key })).json()) as { id: string };
    const jobs = await tool("list_jobs", {});
    expect((jobs.data as { id: string }[]).some((j) => j.id === job.id)).toBe(false);
    expect((await tool("list_jobs", {}, WORK)).data as { id: string }[]).toEqual(expect.arrayContaining([expect.objectContaining({ id: job.id })]));
    expect((await tool("answer_question", { question_id: "no-such", answer: "x" })).isError).toBe(true);
    expect((await tool("create_job", { repo: "x" })).isError).toBe(true);
  });

  it("AC-11.3 no token, a wrong token, or unset tokens give 401", async () => {
    expect((await call(rpc("tools/list", undefined, { token: null }))).status).toBe(401);
    expect((await call(rpc("tools/list", undefined, { token: "wrong" }))).status).toBe(401);
    expect((await call(rpc("tools/list", undefined, { token: null, path: "/p/mcp/wrong" }))).status).toBe(401);
    expect((await callWith(rpc("tools/list"), { MCP_TOKEN_PERSONAL: "" })).status).toBe(401);
    expect((await callWith(rpc("tools/list", undefined, { token: "" }), { MCP_TOKEN_PERSONAL: "", MCP_TOKEN_WORK: "" })).status).toBe(401);
    expect((await call(new Request("https://hub.test/p/mcp", { method: "GET", headers: { authorization: `Bearer ${PERSONAL}` } }))).status).toBe(405);
  });
});
