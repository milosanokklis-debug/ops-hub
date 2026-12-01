import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "deploy.sh");

/** A fake `npx` that answers `wrangler d1 migrations list` with `listOut` and logs every call. */
function run(listOut: string, listExit = 0) {
  const root = mkdtempSync(join(tmpdir(), "deploy-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "calls.log");
  writeFileSync(
    join(bin, "npx"),
    `#!/usr/bin/env bash\necho "$*" >> "${log}"\ncase "$*" in\n*"migrations list"*) echo "${listOut}"; exit ${listExit};;\nesac\n`,
  );
  chmodSync(join(bin, "npx"), 0o755);
  const r = spawnSync("bash", [SCRIPT], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
  let calls = "";
  try { calls = readFileSync(log, "utf8"); } catch {}
  return { r, calls };
}

describe("scripts/deploy.sh", () => {
  it("deploys when no migrations are pending", () => {
    const { r, calls } = run("No migrations to apply!");
    expect(r.status).toBe(0);
    expect(calls).toContain("wrangler deploy");
  });
  it("refuses when migrations are pending", () => {
    const { r, calls } = run("Migrations to be applied: 0013_job_mode.sql");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("pending migrations");
    expect(calls).not.toContain("wrangler deploy");
  });
  it("refuses when the list fails", () => {
    const { r, calls } = run("auth error", 1);
    expect(r.status).toBe(1);
    expect(calls).not.toContain("wrangler deploy");
  });
});
