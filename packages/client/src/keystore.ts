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
  const want = env.OPS_HUB_KEY_STORE || "auto";
  if (!["auto", "file", "keychain"].includes(want)) throw new Error(`OPS_HUB_KEY_STORE must be auto, file or keychain, not ${want}`);
  if (want === "file") return "file";
  if (process.platform === "darwin" && has("security")) return "macos";
  if (process.platform === "linux" && has("secret-tool")) return "secret-tool";
  if (want === "keychain") throw new Error("no OS keychain found (need macOS `security` or Linux `secret-tool`)");
  return "file";
}

/** Stores the key and returns a description of where. */
export function saveKey(privateKey: string, env: Env): string {
  if (!/^[A-Za-z0-9+/=]+$/.test(privateKey)) throw new Error("private key must be base64");
  const store = pick(env);
  const forced = env.OPS_HUB_KEY_STORE === "keychain";
  if (store === "macos") {
    // `security -i` reads the command from stdin, so the key never appears in argv / ps.
    const r = spawnSync("security", ["-i"], { input: `add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -w ${privateKey}\n`, stdio: ["pipe", "ignore", "ignore"] });
    // `security -i` can exit 0 when the inner command failed, so read the key back to confirm.
    const back = spawnSync("security", ["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"], { encoding: "utf8" });
    if (r.status === 0 && back.status === 0 && back.stdout.trim() === privateKey) return `macOS Keychain (service ${SERVICE}, account ${ACCOUNT})`;
    if (forced) throw new Error("security add-generic-password failed");
  } else if (store === "secret-tool") {
    const r = spawnSync("secret-tool", ["store", "--label", "ops-hub device key", "service", SERVICE, "account", ACCOUNT], { input: privateKey, stdio: ["pipe", "ignore", "ignore"] });
    if (r.status === 0) return `Secret Service (service=${SERVICE} account=${ACCOUNT})`;
    if (forced) throw new Error("secret-tool store failed");
  }
  return saveFile(privateKey, env);
}

function saveFile(privateKey: string, env: Env): string {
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
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  } else if (store === "secret-tool") {
    const r = spawnSync("secret-tool", ["lookup", "service", SERVICE, "account", ACCOUNT], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  // auto mode may have fallen back to the file when the keychain was unusable
  const file = join(configDir(env), ACCOUNT);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}
