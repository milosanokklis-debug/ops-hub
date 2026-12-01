import { env } from "cloudflare:test";

/** Puts both lane consoles back to a fresh idle state with nothing waiting (tests share one database per file). */
export async function resetConsoles(): Promise<void> {
  await env.DB.prepare(
    `UPDATE consoles SET state = 'idle', session_id = NULL, reset_at = NULL, resets = 0, status = NULL,
       consumed_seq = (SELECT COALESCE(MAX(seq), 0) FROM console_messages), owner_waiting_at = NULL, first_event_at = NULL,
       last_event_at = NULL, events_waiting = 0, urgent_waiting_at = NULL, turn_id = NULL, turn_kind = NULL, turn_device_id = NULL, turn_token_hash = NULL,
       turn_claimed_at = NULL, turn_expires_at = NULL, turn_resets = NULL`,
  ).run();
}

export const consoleRow = (lane: string) =>
  env.DB.prepare("SELECT * FROM consoles WHERE lane = ?").bind(lane).first<Record<string, unknown>>();
