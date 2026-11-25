import { authenticateDevice, authenticatePerson } from "./auth";
import { errorResponse, HttpError, json, notFound } from "./http";
import { match, type Base, type Route } from "./router";
import { deviceRoutes } from "./routes/devices";
import { eventRoutes } from "./routes/events";
import { jobRoutes } from "./routes/jobs";
import { notificationRoutes } from "./routes/notifications";
import { proposalRoutes } from "./routes/proposals";
import { handlePublic } from "./routes/public";
import { scheduleRoutes } from "./routes/schedule";
import { settingsRoutes } from "./routes/settings";
import { taskRoutes } from "./routes/tasks";
import { tick } from "./tick";

const routes: Route[] = [...taskRoutes, ...jobRoutes, ...deviceRoutes, ...eventRoutes, ...settingsRoutes, ...scheduleRoutes, ...proposalRoutes, ...notificationRoutes];

const MAX_BODY = 1024 * 1024;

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
  const now = Date.now();
  // The signature covers the raw bytes; handlers get the decoded text.
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) throw new HttpError(413, "too_large", "body over 1 MB");
  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.length > MAX_BODY) throw new HttpError(413, "too_large", "body over 1 MB");
  const body = new TextDecoder().decode(raw);
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
  if (url.pathname.startsWith("/p/")) {
    const res = await handlePublic({ env, request, url, raw, body, now, waitUntil });
    if (res) return res;
    throw notFound();
  }
  let base: Base;
  let path: string;
  if (url.pathname.startsWith("/d/v1/")) [base, path] = ["device", url.pathname.slice(5)];
  else if (url.pathname.startsWith("/v1/")) [base, path] = ["person", url.pathname.slice(3)];
  else throw notFound();
  // Proof first, so unknown routes reveal nothing to unauthenticated callers.
  const caller = base === "device" ? await authenticateDevice(request, env, raw, now) : await authenticatePerson(request, env);
  const m = match(routes, base, request.method, path);
  if (!m) throw notFound();
  return m.route.handler({ env, caller, body, url, params: m.params, now, waitUntil });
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
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await tick(env, controller.scheduledTime, controller.cron, (p) => ctx.waitUntil(p));
  },
} satisfies ExportedHandler<Env>;
