/** D1 read/write budget: counts the rows each query reads (D1 `meta.rows_read`) so CI and the hub can check them. */

export interface D1Counter { rows_read: number; rows_written: number }

const add = (c: D1Counter, meta: Partial<D1Meta> | undefined) => {
  c.rows_read += meta?.rows_read ?? 0;
  c.rows_written += meta?.rows_written ?? 0;
};

class CountingStatement {
  constructor(readonly inner: D1PreparedStatement, private readonly c: D1Counter) {}

  bind(...values: unknown[]): CountingStatement {
    return new CountingStatement(this.inner.bind(...values), this.c);
  }

  async all<T>(): Promise<D1Result<T>> {
    const r = await this.inner.all<T>();
    add(this.c, r.meta);
    return r;
  }

  async run<T>(): Promise<D1Result<T>> {
    const r = await this.inner.run<T>();
    add(this.c, r.meta);
    return r;
  }

  // D1's first() and raw() drop meta, so both go through all(), which runs the same SQL.
  async first<T>(col?: string): Promise<T | null> {
    const row = (await this.all<Record<string, unknown>>()).results[0];
    if (!row) return null;
    if (col === undefined) return row as T;
    if (!(col in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${col})`);
    return row[col] as T;
  }

  async raw<T>(options?: { columnNames?: boolean }): Promise<unknown[]> {
    const rows = (await this.all<Record<string, unknown>>()).results;
    const values = rows.map((r) => Object.values(r) as T);
    return options?.columnNames ? [Object.keys(rows[0] ?? {}), ...values] : values;
  }
}

/** Wraps db so every prepare(...).all/first/run/raw and batch() adds its meta rows to the returned counter. */
export function countingDb(db: D1Database, counter: D1Counter = { rows_read: 0, rows_written: 0 }): { db: D1Database; counter: D1Counter } {
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => new CountingStatement(target.prepare(sql), counter);
      if (prop === "batch") return async (stmts: CountingStatement[]) => {
        const rs = await target.batch(stmts.map((s) => s.inner));
        for (const r of rs) add(counter, r.meta);
        return rs;
      };
      const v = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db: wrapped, counter };
}

/**
 * The rows this isolate read and wrote since its last flush, per key: `loop:<name>` for a tick loop, `route:<METHOD>
 * <pattern>` for an HTTP route. Each fetch and loop counts through meter(); flushUsage() adds the keys and their sum
 * (today's d1_usage total) in one batch. Rows of an isolate that dies before its flush are lost, so the count is a
 * floor: the guard at 80% of the limit leaves room for that.
 */
interface KeyCounter extends D1Counter { calls: number }
const pending = new Map<string, KeyCounter>();
let flushedAt = 0;
const FLUSH_EVERY_MS = 60_000;
// Route keys are capped (odd paths cannot grow the map); loop keys are a fixed set and always keep their own key.
const MAX_ROUTE_KEYS = 40;
const OTHER = "route:other";

function counterFor(key: string): KeyCounter {
  if (key.startsWith("route:") && !pending.has(key) && [...pending.keys()].filter((k) => k.startsWith("route:")).length >= MAX_ROUTE_KEYS - 1) key = OTHER;
  let c = pending.get(key);
  if (!c) pending.set(key, (c = { rows_read: 0, rows_written: 0, calls: 0 }));
  return c;
}

/** env with its DB counting into this isolate's pending totals under key; each call is one call of key. */
export function meter(env: Env, key: string): Env {
  const c = counterFor(key);
  c.calls++;
  return { ...env, DB: countingDb(env.DB, c).db };
}

const KEY_UPSERT = `INSERT INTO d1_usage_keys (day, key, rows_read, rows_written, calls) VALUES (?1, ?2, ?3, ?4, ?5)
  ON CONFLICT (day, key) DO UPDATE SET rows_read = rows_read + ?3, rows_written = rows_written + ?4, calls = calls + ?5`;

/** One batch: the total into today's d1_usage row and one UPSERT per key that read or wrote; at most once a minute,
 * or now when forced (end of a tick). Keys idle for a whole flush leave the map. */
export async function flushUsage(db: D1Database, nowMs: number, force = false): Promise<void> {
  if (!force && nowMs - flushedAt < FLUSH_EVERY_MS) return;
  const taken: [string, KeyCounter][] = [];
  for (const [key, c] of pending) {
    if (c.rows_read === 0 && c.rows_written === 0) {
      if (c.calls === 0) pending.delete(key);
      else c.calls = 0;
      continue;
    }
    taken.push([key, { ...c }]);
    c.rows_read = c.rows_written = c.calls = 0;
  }
  if (taken.length === 0) return;
  flushedAt = nowMs;
  const r = taken.reduce((s, [, c]) => s + c.rows_read, 0);
  const w = taken.reduce((s, [, c]) => s + c.rows_written, 0);
  const at = new Date(nowMs).toISOString();
  const day = at.slice(0, 10);
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO d1_usage (day, rows_read, rows_written, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (day) DO UPDATE SET rows_read = rows_read + ?2, rows_written = rows_written + ?3, updated_at = ?4`,
      ).bind(day, r, w, at),
      ...taken.map(([key, c]) => db.prepare(KEY_UPSERT).bind(day, key, c.rows_read, c.rows_written, c.calls)),
    ]);
  } catch (e) {
    for (const [key, c] of taken) {
      const p = counterFor(key);
      p.rows_read += c.rows_read;
      p.rows_written += c.rows_written;
      p.calls += c.calls;
    }
    throw e;
  }
}

export interface D1Day { day: string; rows_read: number; rows_written: number; limit: number; guard_pct: number; paused: boolean }

/** Today's stored totals against the guard: paused once rows_read reaches guard_pct of the daily limit. */
export async function d1Today(db: D1Database, nowMs: number, s: { d1_daily_read_limit: number; d1_guard_pct: number }): Promise<D1Day> {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const row = await db.prepare("SELECT rows_read, rows_written FROM d1_usage WHERE day = ?").bind(day)
    .first<{ rows_read: number; rows_written: number }>();
  const rows_read = row?.rows_read ?? 0;
  return {
    day, rows_read, rows_written: row?.rows_written ?? 0, limit: s.d1_daily_read_limit, guard_pct: s.d1_guard_pct,
    paused: rows_read >= (s.d1_daily_read_limit * s.d1_guard_pct) / 100,
  };
}
