/**
 * Event log helpers. A write and its event go in one D1 batch (one transaction).
 * Rows a write changes get a per-request nonce in `wtoken`; eventFor() inserts one event per row carrying it,
 * so a no-op write (nothing matched) writes no event.
 */
export const newToken = () => crypto.randomUUID();

export interface EventMeta { at: string; actor: string; type: string }

/** One event per row of `table` whose wtoken = token. dataSql is a constant SQL expression over that row. */
export function eventFor(db: D1Database, table: "tasks" | "jobs" | "questions" | "job_flags" | "projects", token: string, m: EventMeta, dataSql = "'{}'"): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO events (at, actor, type, subject_id, data) SELECT ?, ?, ?, id, ${dataSql} FROM ${table} WHERE wtoken = ?`)
    .bind(m.at, m.actor, m.type, token);
}

export function eventDirect(db: D1Database, subjectId: string, m: EventMeta, data: unknown = {}): D1PreparedStatement {
  return db
    .prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, ?, ?, ?, ?)")
    .bind(m.at, m.actor, m.type, subjectId, JSON.stringify(data));
}
