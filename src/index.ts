import { errorResponse, HttpError, json, notFound } from "./http";

async function health(env: Env): Promise<Response> {
  try {
    await env.DB.prepare("SELECT 1").first();
    return json({ ok: true });
  } catch {
    return json({ ok: false, error: "db_unavailable", detail: "the database did not answer" }, 503);
  }
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health" && request.method === "GET") return health(env);
  throw notFound();
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (e) {
      if (e instanceof HttpError) return errorResponse(e);
      console.error("unhandled", e);
      return json({ error: "internal", detail: "unexpected error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
