import { authenticateDevice, authenticatePerson } from "./auth";
import { bumpChanges, changedBy } from "./changes";
import { d1QuotaResponse, errorResponse, HttpError, isD1Quota, json, notFound } from "./http";
import { match, routeKey, type Base } from "./router";
import { routes } from "./routes/all";
import { handlePublic, publicKey } from "./routes/public";
import { flushUsage, meter } from "./d1-budget";
import { tick } from "./tick";


const MAX_BODY = 1024 * 1024;

async function health(env: Env): Promise<Response> {
  try {
    await env.DB.prepare("SELECT 1").first();
    return json({ ok: true });
  } catch {
    return json({ ok: false, error: "db_unavailable", detail: "the database did not answer" }, 503);
  }
}

async function handle(request: Request, rawEnv: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const [base, path]: [Base | null, string] = url.pathname.startsWith("/d/v1/") ? ["device", url.pathname.slice(5)]
    : url.pathname.startsWith("/v1/") ? ["person", url.pathname.slice(3)] : [null, ""];
  const env = meter(rawEnv, base ? routeKey(routes, base, request.method, path) : publicKey(request.method, url.pathname));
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
  if (!base) throw notFound();
  // Proof first, so unknown routes reveal nothing to unauthenticated callers.
  const caller = base === "device" ? await authenticateDevice(request, env, raw, now) : await authenticatePerson(request, env);
  const m = match(routes, base, request.method, path);
  if (!m) throw notFound();
  return m.route.handler({ env, caller, body, url, params: m.params, now, waitUntil });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const res = await handle(request, env, ctx);
      ctx.waitUntil(flushUsage(env.DB, Date.now()).catch((e) => console.error("d1 usage not flushed", e)));
      if (changedBy(request.method, new URL(request.url).pathname, res.status))
        ctx.waitUntil(bumpChanges(env.DB).catch((e) => console.error("change stamp not bumped", e)));
      return res;
    } catch (e) {
      if (e instanceof HttpError) return errorResponse(e);
      if (isD1Quota(e)) {
        console.warn("d1 quota", e);
        return d1QuotaResponse(Date.now());
      }
      console.error("unhandled", e);
      return json({ error: "internal", detail: "unexpected error" }, 500);
    }
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await tick(env, controller.scheduledTime, controller.cron, (p) => ctx.waitUntil(p));
    await flushUsage(env.DB, controller.scheduledTime, true).catch((e) => console.error("d1 usage not flushed", e));
  },
} satisfies ExportedHandler<Env>;
