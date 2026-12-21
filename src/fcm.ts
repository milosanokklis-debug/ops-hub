/** Firebase Cloud Messaging HTTP v1 with a service account (OAuth2 JWT bearer grant). */
import { importPKCS8, SignJWT } from "jose";

interface ServiceAccount { project_id: string; client_email: string; private_key: string }

let cached: { key: string; token: string; exp: number } | null = null;

export function parseServiceAccount(json: string | undefined): ServiceAccount | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as ServiceAccount;
    return v.project_id && v.client_email && v.private_key ? v : null;
  } catch {
    return null;
  }
}

async function accessToken(sa: ServiceAccount, nowMs: number): Promise<string> {
  const k = `${sa.client_email}:${sa.project_id}`;
  if (cached && cached.key === k && cached.exp > nowMs + 60_000) return cached.token;
  const now = Math.floor(nowMs / 1000);
  const jwt = await new SignJWT({ scope: "https://www.googleapis.com/auth/firebase.messaging" })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(sa.client_email)
    .setAudience("https://oauth2.googleapis.com/token")
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(await importPKCS8(sa.private_key, "RS256"));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  if (!res.ok) throw new Error(`fcm_auth_${res.status}`);
  const b = (await res.json()) as { access_token: string; expires_in: number };
  cached = { key: k, token: b.access_token, exp: nowMs + b.expires_in * 1000 };
  return b.access_token;
}

export type SendResult = "ok" | "unregistered" | `error:${string}`;

export interface PushTarget { token: string; platform: string }

/** v3.88: web tokens get a webpush block, every other token the android block. */
const platformBlock = (platform: string) =>
  platform === "web" ? { webpush: { headers: { Urgency: "high", TTL: "3600" } } } : { android: { priority: "HIGH" } };

/** Sends one data message per token. */
export async function sendData(sa: ServiceAccount, tokens: PushTarget[], data: Record<string, string>, nowMs: number): Promise<SendResult[]> {
  const bearer = await accessToken(sa, nowMs);
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`;
  return Promise.all(
    tokens.map(async ({ token, platform }): Promise<SendResult> => {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify({ message: { token, data, ...platformBlock(platform) } }),
        });
        if (res.ok) return "ok";
        // Only FCM's UNREGISTERED error code drops a token; a plain 404 (e.g. a wrong project) must not.
        let code = "";
        try {
          const b = (await res.json()) as { error?: { details?: { errorCode?: string }[] } };
          code = b.error?.details?.find((d) => d.errorCode)?.errorCode ?? "";
        } catch {}
        if (code === "UNREGISTERED") return "unregistered";
        return `error:${res.status}${code ? `:${code}` : ""}`;
      } catch (e) {
        return `error:${e instanceof Error ? e.name : "fetch"}`;
      }
    }),
  );
}
