/**
 * Where the device private key lives. Order for OPS_HUB_KEY_STORE=auto (default):
 * macOS Keychain (`security`), Linux Secret Service (`secret-tool`), else a 0600 file under
 * $XDG_CONFIG_HOME/ops-hub (or ~/.config/ops-hub). OPS_HUB_KEY_STORE=file|keychain forces one.
 * The private key is never printed.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Env = Record<string, string | undefined>;
const SERVICE = "ops-hub";
const ACCOUNT = "device-key";

export function configDir(env: Env): string {
  const base = env.XDG_CONFIG_HOME || join(env.HOME || env.USERPROFILE || ".", ".config");
  return join(base, "ops-hub");
}

const has = (cmd: string) => spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }).status === 0;

type Store = "macos" | "secret-tool" | "file";

function pick(env: Env): Store {
  const want = env.OPS_HUB_KEY_STORE ?? "auto";
  if (want === "file") return "file";
  if (process.platform === "darwin" && has("security")) return "macos";
  if (process.platform === "linux" && has("secret-tool")) return "secret-tool";
  if (want === "keychain") throw new Error("no OS keychain found (need macOS `security` or Linux `secret-tool`)");
  return "file";
}

/** Stores the key and returns a description of where. */
export function saveKey(privateKey: string, env: Env): string {
  const store = pick(env);
  if (store === "macos") {
    const r = spawnSync("security", ["add-generic-password", "-U", "-s", SERVICE, "-a", ACCOUNT, "-w", privateKey], { stdio: "ignore" });
    if (r.status !== 0) throw new Error("security add-generic-password failed");
    return `macOS Keychain (service ${SERVICE}, account ${ACCOUNT})`;
  }
  if (store === "secret-tool") {
    const r = spawnSync("secret-tool", ["store", "--label", "ops-hub device key", "service", SERVICE, "account", ACCOUNT], { input: privateKey });
    if (r.status !== 0) throw new Error("secret-tool store failed");
    return `Secret Service (service=${SERVICE} account=${ACCOUNT})`;
  }
  const dir = configDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, ACCOUNT);
  writeFileSync(file, privateKey + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  return `file ${file} (mode 0600; no OS keychain was found)`;
}

export function loadKey(env: Env): string | null {
  const store = pick(env);
  if (store === "macos") {
    const r = spawnSync("security", ["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  }
  if (store === "secret-tool") {
    const r = spawnSync("secret-tool", ["lookup", "service", SERVICE, "account", ACCOUNT], { encoding: "utf8" });
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }
  const file = join(configDir(env), ACCOUNT);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}
