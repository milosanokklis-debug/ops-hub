import { authenticateDevice, authenticatePerson } from "./auth";
import { errorResponse, HttpError, json, notFound } from "./http";
import { expireLeases } from "./lease";
import { match, type Base, type Route } from "./router";
import { deviceRoutes } from "./routes/devices";
import { eventRoutes } from "./routes/events";
import { jobRoutes } from "./routes/jobs";
import { proposalRoutes } from "./routes/proposals";
import { scheduleRoutes } from "./routes/schedule";
import { settingsRoutes } from "./routes/settings";
import { taskRoutes } from "./routes/tasks";

const routes: Route[] = [...taskRoutes, ...jobRoutes, ...deviceRoutes, ...eventRoutes, ...settingsRoutes, ...scheduleRoutes, ...proposalRoutes];

async function health(env: Env): Promise<Response> {
  try {
    await env.DB.prepare("SELECT 1").first();
    return json({ ok: true });
  } catch {
    return json({ ok: false, error: "db_unavailable", detail: "the database did not answer" }, 503);
  }
}

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health" && request.method === "GET") return health(env);
  let base: Base;
  let path: string;
  if (url.pathname.startsWith("/d/v1/")) [base, path] = ["device", url.pathname.slice(5)];
  else if (url.pathname.startsWith("/v1/")) [base, path] = ["person", url.pathname.slice(3)];
  else throw notFound();
  const now = Date.now();
  // The signature covers the raw bytes; handlers get the decoded text.
  const raw = new Uint8Array(await request.arrayBuffer());
  const body = new TextDecoder().decode(raw);
  // Proof first, so unknown routes reveal nothing to unauthenticated callers.
  const caller = base === "device" ? await authenticateDevice(request, env, raw, now) : await authenticatePerson(request, env);
  const m = match(routes, base, request.method, path);
  if (!m) throw notFound();
  return m.route.handler({ env, caller, body, url, params: m.params, now, waitUntil: (p) => ctx.waitUntil(p) });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handle(request, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return errorResponse(e);
      console.error("unhandled", e);
      return json({ error: "internal", detail: "unexpected error" }, 500);
    }
  },
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await expireLeases(env.DB, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
