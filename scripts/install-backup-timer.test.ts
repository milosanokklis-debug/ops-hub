import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "install-backup-timer.sh");
const REPO = resolve(__dirname, "..");

function setup() {
  const root = mkdtempSync(join(tmpdir(), "backup-timer-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  mkdirSync(bin);
  mkdirSync(home);
  const log = join(root, "systemctl.log");
  const on = join(root, "enabled");
  writeFileSync(join(bin, "npx"), "#!/usr/bin/env bash\nexit 0\n");
  writeFileSync(
    join(bin, "systemctl"),
    `#!/usr/bin/env bash\necho "$*" >> ${log}\n` +
      `case "$*" in *is-enabled*) [ -f ${on} ] ;; *"enable --now"*) touch ${on} ;; esac\n`,
  );
  chmodSync(join(bin, "npx"), 0o755);
  chmodSync(join(bin, "systemctl"), 0o755);
  return { root, bin, home, log, units: join(home, ".config", "systemd", "user") };
}

function run(s: ReturnType<typeof setup>, ...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: s.home, PATH: `${s.bin}:/usr/bin:/bin` };
  delete env.XDG_CONFIG_HOME;
  return spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8" });
}

const logged = (s: ReturnType<typeof setup>) => (existsSync(s.log) ? readFileSync(s.log, "utf8") : "");

describe("install-backup-timer.sh", () => {
  it("writes both units with the repo path and enables the timer", () => {
    const s = setup();
    const r = run(s);
    expect(r.status, r.stderr).toBe(0);
    const svc = readFileSync(join(s.units, "ops-hub-backup.service"), "utf8");
    expect(svc).toContain(`${REPO}/scripts/backup-local.sh`);
    expect(svc).toContain(`Environment=PATH=${s.bin}:/usr/bin:/bin`);
    expect(svc).not.toContain("@");
    expect(readFileSync(join(s.units, "ops-hub-backup.timer"), "utf8")).toContain("OnCalendar=");
    expect(existsSync(join(s.home, "backups", "ops-hub"))).toBe(true);
    expect(logged(s)).toContain("--user daemon-reload");
    expect(logged(s)).toContain("--user enable --now ops-hub-backup.timer");
  });

  it("a second run changes nothing, and --dry-run writes nothing", () => {
    const s = setup();
    expect(run(s).status).toBe(0);
    const svc = join(s.units, "ops-hub-backup.service");
    const before = statSync(svc).mtimeMs;
    writeFileSync(s.log, "");
    const again = run(s);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain("ok");
    expect(logged(s)).not.toContain("enable --now");
    expect(logged(s)).not.toContain("daemon-reload");
    expect(statSync(svc).mtimeMs).toBe(before);

    const t = setup();
    const dry = run(t, "--dry-run");
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("would");
    expect(existsSync(t.units)).toBe(false);
    expect(existsSync(join(t.home, "backups"))).toBe(false);
    expect(logged(t)).not.toContain("enable --now");
  });

  it("works when started as `bash install-backup-timer.sh` from inside scripts/", () => {
    const s = setup();
    const env: Record<string, string | undefined> = { ...process.env, HOME: s.home, PATH: `${s.bin}:/usr/bin:/bin` };
    delete env.XDG_CONFIG_HOME;
    const r = spawnSync("bash", ["install-backup-timer.sh"], { env, encoding: "utf8", cwd: __dirname });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(s.units, "ops-hub-backup.service"), "utf8")).toContain(`${REPO}/scripts/backup-local.sh`);
  });

  it("honours XDG_CONFIG_HOME", () => {
    const s = setup();
    const xdg = join(s.root, "xdg");
    const env = { ...process.env, HOME: s.home, PATH: `${s.bin}:/usr/bin:/bin`, XDG_CONFIG_HOME: xdg };
    expect(spawnSync("bash", [SCRIPT], { env, encoding: "utf8" }).status).toBe(0);
    expect(existsSync(join(xdg, "systemd", "user", "ops-hub-backup.timer"))).toBe(true);
  });

  it("fails with a clear message when npx is not on the PATH", () => {
    const s = setup();
    const env: Record<string, string | undefined> = { ...process.env, HOME: s.home, PATH: "/nonexistent" };
    const r = spawnSync("/bin/bash", [SCRIPT], { env, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("npx");
  });
});
