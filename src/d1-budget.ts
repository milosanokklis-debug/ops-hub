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
 * The rows this isolate read and wrote since its last flush. Each fetch and tick counts through meter(); flushUsage()
 * adds them to today's d1_usage row. Rows of an isolate that dies before its flush are lost, so the count is a floor:
 * the guard at 80% of the limit leaves room for that.
 */
const pending: D1Counter = { rows_read: 0, rows_written: 0 };
let flushedAt = 0;
const FLUSH_EVERY_MS = 60_000;

/** env with its DB counting into this isolate's pending totals. */
export function meter(env: Env): Env {
  return { ...env, DB: countingDb(env.DB, pending).db };
}

/** One UPSERT of the pending totals into today's row: at most once a minute, or now when forced (end of a tick). */
export async function flushUsage(db: D1Database, nowMs: number, force = false): Promise<void> {
  if (!force && nowMs - flushedAt < FLUSH_EVERY_MS) return;
  const { rows_read: r, rows_written: w } = pending;
  if (r === 0 && w === 0) return;
  pending.rows_read = 0;
  pending.rows_written = 0;
  flushedAt = nowMs;
  const at = new Date(nowMs).toISOString();
  try {
    await db.prepare(
      `INSERT INTO d1_usage (day, rows_read, rows_written, updated_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (day) DO UPDATE SET rows_read = rows_read + ?2, rows_written = rows_written + ?3, updated_at = ?4`,
    ).bind(at.slice(0, 10), r, w, at).run();
  } catch (e) {
    pending.rows_read += r;
    pending.rows_written += w;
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
