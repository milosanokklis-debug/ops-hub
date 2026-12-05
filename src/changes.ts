/** v3.43: the change stamp, kv `change_seq`. GET /changes reads it so pollers skip a full read when nothing changed. */

/** Writes that leave it alone: telemetry and leases, which would otherwise move it every minute. */
const QUIET = /^\/(d\/v1\/(heartbeat|runs|usage\/windows|feeds\/health|console\/(claim|renew)|queue\/[^/]+\/renew)|p\/github)$/;

/** True when a request's response means the hub's state changed (a non-GET 2xx with a body, off the quiet list). */
export function changedBy(method: string, path: string, status: number): boolean {
  return method !== "GET" && status >= 200 && status < 300 && status !== 204 && !QUIET.test(path);
}

export async function bumpChanges(db: D1Database): Promise<void> {
  await db.prepare("INSERT INTO kv (key, value) VALUES ('change_seq', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1").run();
}

export async function changeSeq(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT value FROM kv WHERE key = 'change_seq'").first<{ value: string }>();
  return row ? Number(row.value) : 0;
}
