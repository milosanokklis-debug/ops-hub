import { eventDirect } from "./events";
import { loadSettings } from "./settings";
import { iso } from "./time";

export type ReplanReason = "partly" | "new_due_soon" | "estimate_changed" | "rollover";

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

/**
 * v2.3: logs replan.requested for the task. When settings.replan_url and REPLAN_SECRET are set, also POSTs
 * {task_id, reason, event_id} there (in the background); the outcome is logged as replan.sent or replan.failed.
 * Never throws for the delivery.
 */
export async function requestReplan(env: Env, waitUntil: (p: Promise<unknown>) => void, taskId: string, reason: ReplanReason, actor: string, nowMs: number): Promise<void> {
  const db = env.DB;
  const at = iso(nowMs);
  const row = await db
    .prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, ?, 'replan.requested', ?, ?) RETURNING id")
    .bind(at, actor, taskId, JSON.stringify({ task_id: taskId, reason }))
    .first<{ id: number }>();
  const settings = await loadSettings(db);
  if (!settings.replan_url || !env.REPLAN_SECRET) return;
  const url = settings.replan_url;
  const body = JSON.stringify({ task_id: taskId, reason, event_id: row!.id });
  waitUntil(
    (async () => {
      let data: Record<string, unknown>;
      let ok = false;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "X-Ops-Hub-Signature-256": "sha256=" + (await hmacHex(env.REPLAN_SECRET!, body)) },
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        });
        ok = res.ok;
        data = { task_id: taskId, status: res.status };
      } catch (e) {
        data = { task_id: taskId, error: e instanceof Error ? e.name : "error" };
      }
      try {
        await eventDirect(db, taskId, { at: new Date().toISOString(), actor: "hub", type: ok ? "replan.sent" : "replan.failed" }, data).run();
      } catch (e) {
        console.error("replan event", e);
      }
    })(),
  );
}
