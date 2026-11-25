/** Ops alerts (contract v2.9): a silent device and a dead job each get one push. */
import { enqueue } from "../notify";
import { loadSettings } from "../settings";
import { iso } from "../time";

const M = 60_000;
const DAY = 24 * 60 * M;

export async function opsAlerts(env: Env, nowMs: number): Promise<void> {
  const db = env.DB;
  const s = await loadSettings(db);
  const { results: silent } = await db.prepare(
    `SELECT d.id, d.name, h.at FROM devices d
       JOIN heartbeats h ON h.id = (SELECT id FROM heartbeats WHERE device_id = d.id ORDER BY at DESC, id DESC LIMIT 1)
     WHERE h.at <= ? AND h.at > ?`,
  ).bind(iso(nowMs - s.heartbeat_stale_min * M), iso(nowMs - DAY)).all<{ id: string; name: string; at: string }>();
  const { results: dead } = await db.prepare("SELECT id, title, attempts FROM jobs WHERE state = 'dead' AND updated_at > ?")
    .bind(iso(nowMs - DAY)).all<{ id: string; title: string; attempts: number }>();
  const stmts: D1PreparedStatement[] = [];
  for (const d of silent) {
    const min = Math.floor((nowMs - Date.parse(d.at)) / M);
    // One push per silence: the key carries the last heartbeat, so a new silence gets a new push.
    stmts.push(...enqueue(db, { kind: "offline", dedupe_key: `offline:${d.id}:${d.at}`, title: "PC offline", body: `${d.name} has sent no heartbeat for ${min} minutes.` }, nowMs));
  }
  for (const j of dead)
    stmts.push(...enqueue(db, { kind: "dead", dedupe_key: `dead:${j.id}`, title: "Job dead", body: `${j.title} stopped after ${j.attempts} attempts.` }, nowMs));
  if (stmts.length) await db.batch(stmts);
}
