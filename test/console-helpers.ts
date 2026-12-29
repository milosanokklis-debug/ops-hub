import { env } from "cloudflare:test";
import { call, deviceReq, personCall, type TestDevice } from "./helpers";

/** Puts both lane consoles back to a fresh idle state with nothing waiting (tests share one database per file). */
export async function resetConsoles(): Promise<void> {
  await env.DB.prepare("DELETE FROM consoles WHERE terminal > 1").run();
  await env.DB.prepare(
    `UPDATE consoles SET state = 'idle', session_id = NULL, reset_at = NULL, resets = 0, status = NULL,
       consumed_seq = (SELECT COALESCE(MAX(seq), 0) FROM console_messages), owner_waiting_at = NULL, first_event_at = NULL,
       last_event_at = NULL, events_waiting = 0, urgent_waiting_at = NULL, turn_id = NULL, turn_kind = NULL, turn_device_id = NULL, turn_token_hash = NULL,
       turn_claimed_at = NULL, turn_expires_at = NULL, turn_resets = NULL`,
  ).run();
}

export const consoleRow = (lane: string) =>
  env.DB.prepare("SELECT * FROM consoles WHERE lane = ? AND terminal = 1").bind(lane).first<Record<string, unknown>>();

/** A device call with an optional X-Console-Token. */
export async function consoleCall(d: TestDevice, method: string, path: string, body?: unknown, token?: string): Promise<Response> {
  const req = await deviceReq(d, method, path, body);
  if (token !== undefined) req.headers.set("X-Console-Token", token);
  return call(req);
}

/** A live console turn of the device's lane, of the given kind (an owner message, a claim, then the kind set). */
export async function consoleTurn(d: TestDevice, kind: "owner" | "event" = "owner"): Promise<string> {
  await resetConsoles();
  await personCall("POST", `/consoles/${d.lane}/messages`, { text: "go" });
  const r = await consoleCall(d, "POST", "/console/claim", {});
  if (r.status !== 200) throw new Error(`console claim: ${r.status}`);
  await env.DB.prepare("UPDATE consoles SET turn_kind = ? WHERE lane = ?").bind(kind, d.lane).run();
  return ((await r.json()) as { token: string }).token;
}

/** The token of a live concierge turn of hub device `d`, started by the verified owner. */
export async function conciergeToken(d: TestDevice): Promise<string> {
  await resetConsoles();
  await personCall("POST", "/consoles/concierge/messages", { text: "go" });
  const r = await consoleCall(d, "POST", "/console/claim", { console: "concierge" });
  if (r.status !== 200) throw new Error(`concierge claim: ${r.status}`);
  return ((await r.json()) as { token: string }).token;
}

/** A lane console's turn that a message the Concierge relayed started. */
export async function relayedTurn(d: TestDevice, hub: TestDevice): Promise<string> {
  const sent = await consoleCall(hub, "POST", `/concierge/lanes/${d.lane}/console/messages`, { text: "go" }, await conciergeToken(hub));
  if (sent.status !== 201) throw new Error(`relay: ${sent.status}`);
  return ((await (await consoleCall(d, "POST", "/console/claim", {})).json()) as { token: string }).token;
}
