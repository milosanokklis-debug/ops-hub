import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const db = env.DB;

describe("migration 0033 (kit faults)", () => {
  it("adds the kit_faults audit table with indexes on (fingerprint) and (device_id, created_at)", async () => {
    const cols = (await db.prepare("SELECT name FROM pragma_table_info('kit_faults')").all<{ name: string }>()).results.map((r) => r.name);
    expect(cols).toEqual(["id", "fingerprint", "job_id", "device_id", "lane", "source_job_id", "sighting", "created_at"]);
    const idx = (await db.prepare("SELECT name FROM pragma_index_list('kit_faults')").all<{ name: string }>()).results.map((r) => r.name);
    const on = async (name: string) => (await db.prepare(`SELECT name FROM pragma_index_info('${name}')`).all<{ name: string }>()).results.map((r) => r.name);
    const keyed = await Promise.all(idx.map(on));
    expect(keyed).toContainEqual(["fingerprint"]);
    expect(keyed).toContainEqual(["device_id", "created_at"]);
  });
});
