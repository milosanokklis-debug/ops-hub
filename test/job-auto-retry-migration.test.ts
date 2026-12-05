import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("migration 0030 (job auto-retry)", () => {
  it("AC-1 jobs carry auto_retries (default 0) and the jobs_auto_retry index", async () => {
    const { results: cols } = await env.DB.prepare("PRAGMA table_info(jobs)").all<{ name: string; dflt_value: string | null; notnull: number }>();
    const col = cols.find((c) => c.name === "auto_retries");
    expect(col).toMatchObject({ dflt_value: "0", notnull: 1 });
    const { results: idx } = await env.DB.prepare("PRAGMA index_list(jobs)").all<{ name: string; partial: number }>();
    expect(idx.find((i) => i.name === "jobs_auto_retry")).toMatchObject({ partial: 1 });
  });
});
