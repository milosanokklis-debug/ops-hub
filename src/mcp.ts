/**
 * Remote MCP server (contract v2.11): Streamable HTTP, JSON responses, stateless. The token picks the lane.
 * Each tool runs the matching hub route as a lane-scoped caller, so validation and lane rules are the same.
 */
import type { Caller, Lane } from "./auth";
import { HttpError, json } from "./http";
import { match, type Base } from "./router";
import { routes } from "./routes/all";

const enc = new TextEncoder();
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

async function digest(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

/** Compares SHA-256 digests in constant time; an unset or empty secret matches nothing. */
async function same(given: string, secret: string | undefined): Promise<boolean> {
  if (!secret || !given) return false;
  const [a, b] = await Promise.all([digest(given), digest(secret)]);
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

async function laneFor(env: Env, token: string): Promise<Lane | null> {
  // Equal tokens could not tell the lanes apart: refuse both.
  if (env.MCP_TOKEN_PERSONAL && env.MCP_TOKEN_PERSONAL === env.MCP_TOKEN_WORK) return null;
  const [p, w] = await Promise.all([same(token, env.MCP_TOKEN_PERSONAL), same(token, env.MCP_TOKEN_WORK)]);
  return p ? "personal" : w ? "work" : null;
}

type Props = Record<string, { type: string | string[]; enum?: string[]; description?: string }>;
const schema = (properties: Props, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const STATUS = { type: "string", enum: ["open", "in_progress", "done", "dropped"] };

interface Tool { name: string; description: string; inputSchema: ReturnType<typeof schema>; call: (a: Record<string, unknown>) => { method: string; path: string; body?: unknown; base?: Base } }

const q = (o: Record<string, unknown>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined) p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
};
const seg = (v: unknown) => encodeURIComponent(String(v ?? ""));

const TOOLS: Tool[] = [
  {
    name: "list_tasks",
    description: "List tasks in this lane. Filters: status, kind, due_before (ISO time).",
    inputSchema: schema({ status: STATUS, kind: { type: "string", enum: ["homework", "email", "application", "personal"] }, due_before: { type: "string" } }),
    call: (a) => ({ method: "GET", path: `/tasks${q({ status: a.status, kind: a.kind, due_before: a.due_before })}` }),
  },
  {
    name: "patch_task",
    description: "Change a task's status, estimate_min (minutes left) or due_at.",
    inputSchema: schema({ task_id: { type: "string" }, status: STATUS, estimate_min: { type: ["integer", "null"] }, due_at: { type: ["string", "null"] } }, ["task_id"]),
    call: ({ task_id, ...rest }) => ({ method: "PATCH", path: `/tasks/${seg(task_id)}`, body: rest }),
  },
  {
    name: "task_progress",
    description: "Answer a progress check for a task: done, partly (with minutes_left) or not_started.",
    inputSchema: schema({ task_id: { type: "string" }, answer: { type: "string", enum: ["done", "partly", "not_started"] }, minutes_left: { type: "integer" } }, ["task_id", "answer"]),
    call: ({ task_id, ...rest }) => ({ method: "POST", path: `/tasks/${seg(task_id)}/progress`, body: rest }),
  },
  {
    name: "quick",
    description: "A short fixed-wording answer: today, next or due.",
    inputSchema: schema({ which: { type: "string", enum: ["today", "next", "due"] } }, ["which"]),
    call: (a) => ({ method: "GET", path: `/quick/${["today", "next", "due"].includes(String(a.which)) ? a.which : "-"}` }),
  },
  {
    name: "list_jobs",
    description: "List coding jobs in this lane with their questions.",
    inputSchema: schema({}),
    call: () => ({ method: "GET", path: "/jobs" }),
  },
  {
    name: "answer_question",
    description: "Answer an open question a coding job asked.",
    inputSchema: schema({ question_id: { type: "string" }, answer: { type: "string" } }, ["question_id", "answer"]),
    call: ({ question_id, answer }) => ({ method: "POST", path: `/questions/${seg(question_id)}/answer`, body: { answer }, base: "person" }),
  },
];

const rpcError = (id: unknown, code: number, message: string) => json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const ok = (id: unknown, result: unknown) => json({ jsonrpc: "2.0", id, result });
const toolResult = (data: unknown, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(data) }], ...(isError ? { isError: true } : {}) });
const toolError = (error: string, detail: string) => toolResult({ error, detail }, true);

async function runTool(env: Env, lane: Lane, name: string, args: Record<string, unknown>, now: number, waitUntil: (p: Promise<unknown>) => void) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return toolError("unknown_tool", `unknown tool ${name}`);
  const caller: Caller = { kind: "device", actor: `mcp:${lane}`, lane };
  try {
    const { method, path, body, base } = tool.call(args);
    const url = new URL(`https://hub.internal${path}`);
    if (base === "person") {
      // Person-only route: check the question's job lane first.
      const row = await env.DB.prepare("SELECT j.lane FROM questions q JOIN jobs j ON j.id = q.job_id WHERE q.id = ?").bind(String(args.question_id ?? "")).first<{ lane: string }>();
      if (!row) return toolError("not_found", "no such question");
      if (row.lane !== lane) return toolError("wrong_lane", "that question is in the other lane");
    }
    const m = match(routes, base ?? "device", method, url.pathname);
    if (!m) return toolError("bad_arguments", "no such route for these arguments");
    const res = await m.route.handler({ env, caller, body: body === undefined ? "" : JSON.stringify(body), url, params: m.params, now, waitUntil });
    const text = await res.text();
    const data = text ? (JSON.parse(text) as unknown) : null;
    return res.ok ? toolResult(data) : toolResult(data, true);
  } catch (e) {
    if (e instanceof HttpError) return toolResult({ error: e.error, detail: e.detail }, true);
    if (e instanceof URIError) return toolError("bad_arguments", "an id is not valid text");
    throw e;
  }
}

export async function mcp(env: Env, request: Request, pathToken: string | null, body: string, now: number, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  const auth = request.headers.get("authorization") ?? "";
  const token = pathToken ?? (/^bearer /i.test(auth) ? auth.slice(7).trim() : "");
  const lane = await laneFor(env, token);
  if (!lane) throw new HttpError(401, "bad_proof", "bad MCP token");
  if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "POST only (no SSE stream)");
  let msg: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(body);
  } catch {
    return rpcError(null, -32700, "parse error");
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") return rpcError(null, -32600, "invalid request (no batches)");
  // A response from the client (no method) is acknowledged like a notification.
  if (typeof msg.method !== "string") return msg.id !== undefined ? new Response(null, { status: 202 }) : rpcError(null, -32600, "invalid request");
  if (msg.id === undefined) return new Response(null, { status: 202 }); // a notification
  const p = msg.params ?? {};
  switch (msg.method) {
    case "initialize": {
      const asked = String(p.protocolVersion ?? "");
      return ok(msg.id, { protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: "ops-hub", version: "2.0.0" } });
    }
    case "ping":
      return ok(msg.id, {});
    case "tools/list":
      return ok(msg.id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const args = p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments) ? (p.arguments as Record<string, unknown>) : {};
      return ok(msg.id, await runTool(env, lane, String(p.name ?? ""), args, now, waitUntil));
    }
    default:
      return rpcError(msg.id, -32601, `method not found: ${msg.method}`);
  }
}
