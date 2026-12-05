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
