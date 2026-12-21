import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { vi } from "vitest";
import worker from "../src/index";

/** Runs the cron handler once at `at` (ms), optionally with extra or replaced env values. */
export async function tick(at: number, over: Partial<Env> = {}, cron = "* * * * *"): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled({ scheduledTime: at, cron, noRetry() {} } as ScheduledController, { ...env, ...over } as Env, ctx);
  await waitOnExecutionContext(ctx);
}

/** The first 5-minute mark at or after ms: the progress loop runs only on those (a669afb0). */
export const fiveMinTick = (ms = Date.now()): number => Math.ceil(ms / 300_000) * 300_000;

/** Calls fetch on the Worker with extra or replaced env values. */
export async function callWith(req: Request, over: Partial<Env> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...env, ...over } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

let sa: Promise<string> | undefined;
/** A Firebase service account JSON with a key made at run time (nothing committed). */
export function serviceAccount(): Promise<string> {
  sa ??= (async () => {
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    return JSON.stringify({ type: "service_account", project_id: "test-proj", client_email: "hub@test-proj.iam.gserviceaccount.com", private_key: await exportPKCS8(privateKey) });
  })();
  return sa;
}

export interface FcmMessage { token: string; data: Record<string, string>; android?: unknown; webpush?: unknown }

/** Stubs Google's token and FCM endpoints. Tokens in `unregistered` get FCM's UNREGISTERED 404. Other URLs pass through. */
export function fakeFcm() {
  const messages: FcmMessage[] = [];
  const unregistered = new Set<string>();
  /** Tokens that get a plain 404 (e.g. a wrong project), which must not drop the token. */
  const plain404 = new Set<string>();
  const real = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    if (req.url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "test-access", expires_in: 3600, token_type: "Bearer" });
    if (req.url === "https://fcm.googleapis.com/v1/projects/test-proj/messages:send") {
      if (req.headers.get("authorization") !== "Bearer test-access") return new Response("no auth", { status: 401 });
      const { message } = (await req.json()) as { message: FcmMessage };
      if (plain404.has(message.token)) return Response.json({ error: { code: 404, status: "NOT_FOUND", message: "Requested entity was not found." } }, { status: 404 });
      if (unregistered.has(message.token))
        return Response.json({ error: { code: 404, status: "NOT_FOUND", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }] } }, { status: 404 });
      messages.push(message);
      return Response.json({ name: "projects/test-proj/messages/1" });
    }
    return real(input as RequestInfo, init);
  });
  return { messages, unregistered, plain404, spy, to: (token: string) => messages.filter((m) => m.token === token) };
}

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A one-tap token signed as contract v2.8 says, with the test LINK_SECRET. */
export async function signLink(payload: Record<string, unknown>, secret = "test-link-secret"): Promise<string> {
  const p = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${p}.${b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(p))))}`;
}

export const linkReq = (token: string, method = "POST", body?: unknown) =>
  new Request(`https://hub.test/p/a/${token}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: body === undefined ? {} : { "content-type": "application/json" } });
