import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "backup-local.sh");

/** A fake `npx` that mimics `npx wrangler d1 export ops-hub --remote --output <file>`. */
function setup(fail: boolean) {
  const root = mkdtempSync(join(tmpdir(), "backup-"));
  const bin = join(root, "bin");
  const dir = join(root, "backups");
  mkdirSync(bin);
  mkdirSync(dir);
  const body = fail
    ? `#!/usr/bin/env bash\necho "wrangler: boom" >&2\nexit 7\n`
    : `#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = "--output" ] && out="$2"; shift; done\necho "CREATE TABLE t(x);" > "$out"\n`;
  writeFileSync(join(bin, "npx"), body);
  chmodSync(join(bin, "npx"), 0o755);
  return { root, bin, dir };
}

function run(s: { bin: string; dir: string }) {
  return spawnSync("bash", [SCRIPT], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, BACKUP_DIR: s.dir },
    encoding: "utf8",
  });
}

describe("backup-local.sh", () => {
  it("AC-1.1 writes a valid gzip named for the UTC date", () => {
    const s = setup(false);
    const r = run(s);
    expect(r.status).toBe(0);
    const date = new Date().toISOString().slice(0, 10);
    const f = join(s.dir, `ops-hub-${date}.sql.gz`);
    expect(existsSync(f)).toBe(true);
    expect(gunzipSync(readFileSync(f)).toString()).toContain("CREATE TABLE");
    expect(readdirSync(s.dir).filter((n) => !n.endsWith(".sql.gz"))).toEqual([]);
  });

  it("AC-1.2 keeps only the newest 14", () => {
    const s = setup(false);
    for (let d = 1; d <= 16; d++) writeFileSync(join(s.dir, `ops-hub-2020-01-${String(d).padStart(2, "0")}.sql.gz`), "x");
    expect(run(s).status).toBe(0);
    const names = readdirSync(s.dir).sort();
    expect(names.length).toBe(14);
    expect(names).not.toContain("ops-hub-2020-01-01.sql.gz");
    expect(names).toContain(`ops-hub-${new Date().toISOString().slice(0, 10)}.sql.gz`);
  });

  it("AC-1.3 exits non-zero on failure, writes FAILED and keeps old backups", () => {
    const s = setup(true);
    writeFileSync(join(s.dir, "ops-hub-2020-01-01.sql.gz"), "old");
    const r = run(s);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("backup failed");
    expect(readFileSync(join(s.dir, "FAILED"), "utf8")).toContain("boom");
    expect(readdirSync(s.dir).filter((n) => n.endsWith(".sql.gz"))).toEqual(["ops-hub-2020-01-01.sql.gz"]);
  });

  it("AC-1.3 a later success clears the FAILED marker", () => {
    const s = setup(false);
    writeFileSync(join(s.dir, "FAILED"), "old failure");
    expect(run(s).status).toBe(0);
    expect(existsSync(join(s.dir, "FAILED"))).toBe(false);
  });
});
