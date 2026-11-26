import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === ".git" || n === "package-lock.json" || n === "backup-config.test.ts") continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

describe("local backup config", () => {
  it("AC-2.1 no R2 binding or code is left", () => {
    expect(read("wrangler.toml")).not.toMatch(/r2_buckets|BACKUP/);
    const hits = walk(join(ROOT, "src")).filter((f) => /R2Bucket|env\.BACKUP|nightlyExport/.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
    expect(read("docs/owner-steps.md")).not.toMatch(/r2 bucket|r2_buckets/i);
  });

  it("AC-2.2 timer runs daily at 03:30, persistent, and the service runs the script", () => {
    const timer = read("deploy/systemd/ops-hub-backup.timer");
    expect(timer).toMatch(/OnCalendar=.*03:30/);
    expect(timer).toMatch(/Persistent=true/);
    expect(read("deploy/systemd/ops-hub-backup.service")).toMatch(/ExecStart=.*scripts\/backup-local\.sh/);
  });

  it("AC-2.2 owner steps list install lines and restore with Time Travel before the local file", () => {
    const doc = read("docs/owner-steps.md");
    expect(doc).toContain("systemctl --user enable --now ops-hub-backup.timer");
    const tt = doc.indexOf("d1 time-travel restore");
    const local = doc.indexOf("d1 execute ops-hub --remote --file");
    expect(tt).toBeGreaterThan(-1);
    expect(local).toBeGreaterThan(tt);
  });
});
