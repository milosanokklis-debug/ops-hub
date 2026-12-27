/**
 * ops-hub CLI.
 *   ops-hub keygen [--force]                        new device key; prints the public key for POST /v1/devices
 *   ops-hub set-device <device-id> [--url <hub>]    remember the device id (and hub URL) in the config file
 *   ops-hub call [--print] METHOD PATH [JSON]       signed call; PATH under /d/v1 unless it starts with /v1/ or /health
 *   ops-hub health [--url <hub>]                    GET /health; exit 0 on 200
 *   ops-hub sealed-receive                          prints a one-time public key, reads {sealed, command, device, name} as
 *                                                   JSON on stdin until it closes, prints the value as a JSON string
 * Settings: --url / OPS_HUB_URL, OPS_HUB_DEVICE_ID, else ~/.config/ops-hub/config.json.
 * /v1 calls add CF-Access-Client-Id / CF-Access-Client-Secret from the environment when set.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { health } from "./client.js";
import { configDir, loadKey, saveKey } from "./keystore.js";
import { receiver, type SealFor } from "./seal.js";
import { generateDeviceKeys, importPrivateKey, signRequest } from "./sign.js";

export interface Io {
  env: Record<string, string | undefined>;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  stdin?: AsyncIterable<Buffer>;
  fetch?: typeof fetch;
}

const USAGE = `usage:
  ops-hub keygen [--force]
  ops-hub set-device <device-id> [--url <hub-url>]
  ops-hub call [--print] METHOD PATH [JSON-BODY]
  ops-hub health [--url <hub-url>]
  ops-hub sealed-receive`;

interface Config { url?: string; device_id?: string }

function readConfig(env: Io["env"]): Config {
  const f = join(configDir(env), "config.json");
  if (!existsSync(f)) return {};
  try { return JSON.parse(readFileSync(f, "utf8")) as Config; } catch { return {}; }
}

function takeFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

function takeBool(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const args = [...argv];
  const cmd = args.shift();
  const cfg = readConfig(io.env);
  const url = () => (takeFlag(args, "--url") ?? io.env.OPS_HUB_URL ?? cfg.url)?.replace(/\/+$/, "");
  try {
    switch (cmd) {
      case "health": {
        const u = url();
        if (!u) return fail(io, "no hub URL: pass --url or set OPS_HUB_URL");
        const ok = await health(u, io.fetch);
        if (ok) io.stdout(`ok ${u}/health`);
        else io.stderr(`not ok: ${u}/health did not return 200`);
        return ok ? 0 : 1;
      }
      case "keygen": {
        const force = takeBool(args, "--force");
        if (!force && loadKey(io.env)) return fail(io, "a device key already exists; pass --force to replace it (the old device must then be registered again)");
        const keys = await generateDeviceKeys();
        const where = saveKey(keys.privateKey, io.env);
        io.stdout(`public key: ${keys.publicKey}`);
        io.stdout(`private key stored in: ${where}`);
        io.stdout(`next: register it with POST /v1/devices {name, lane, public_key}, then: ops-hub set-device <id> --url <hub>`);
        return 0;
      }
      case "set-device": {
        const u = takeFlag(args, "--url");
        const id = args.shift();
        if (!id) return fail(io, USAGE);
        const dir = configDir(io.env);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(dir, "config.json"), JSON.stringify({ ...cfg, device_id: id, ...(u ? { url: u.replace(/\/+$/, "") } : {}) }, null, 2) + "\n");
        io.stdout(`saved device ${id} in ${join(dir, "config.json")}`);
        return 0;
      }
      case "call":
        return await call(args, io, cfg, url());
      case "sealed-receive":
        return await sealedReceive(io);
      default:
        io.stderr(USAGE);
        return cmd === undefined || cmd === "help" || cmd === "--help" ? 0 : 2;
    }
  } catch (e) {
    return fail(io, e instanceof Error ? e.message : String(e));
  }
}

/** The private key lives only in this process; the value goes to stdout and nowhere else, an error never holds input. */
async function sealedReceive(io: Io): Promise<number> {
  const { publicKey, open } = await receiver();
  io.stdout(publicKey);
  const chunks: Buffer[] = [];
  for await (const c of io.stdin ?? []) chunks.push(c);
  let value: string;
  try {
    const { sealed, ...f } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as SealFor & { sealed: string };
    value = await open(sealed, f);
  } catch {
    return fail(io, "the sealed text does not open");
  }
  io.stdout(JSON.stringify(value));
  return 0;
}

async function call(args: string[], io: Io, cfg: Config, base: string | undefined): Promise<number> {
  const print = takeBool(args, "--print");
  const [methodArg, pathArg, body] = args;
  if (!methodArg || !pathArg) return fail(io, USAGE);
  if (!base) return fail(io, "no hub URL: pass --url or set OPS_HUB_URL");
  const method = methodArg.toUpperCase();
  if (body !== undefined) JSON.parse(body); // reject bad JSON before sending
  const p = pathArg.startsWith("/") ? pathArg : `/${pathArg}`;
  const headers: Record<string, string> = {};
  let path: string;
  const pathname = p.split("?")[0];
  if (pathname === "/health" || p.startsWith("/v1/")) {
    path = p;
    if (p.startsWith("/v1/") && io.env.CF_ACCESS_CLIENT_ID) {
      headers["CF-Access-Client-Id"] = io.env.CF_ACCESS_CLIENT_ID;
      headers["CF-Access-Client-Secret"] = io.env.CF_ACCESS_CLIENT_SECRET ?? "";
    }
  } else {
    path = p.startsWith("/d/v1/") ? p : `/d/v1${p}`;
    const deviceId = io.env.OPS_HUB_DEVICE_ID ?? cfg.device_id;
    if (!deviceId) return fail(io, "no device id: run ops-hub set-device <id> or set OPS_HUB_DEVICE_ID");
    const priv = loadKey(io.env);
    if (!priv) return fail(io, "no device key: run ops-hub keygen");
    Object.assign(headers, await signRequest({ deviceId, privateKey: await importPrivateKey(priv), method, path, body: body ?? "" }));
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  if (print) {
    io.stdout(`${method} ${base}${path}`);
    for (const [k, v] of Object.entries(headers)) io.stdout(`${k}: ${k === "CF-Access-Client-Secret" ? "(redacted)" : v}`);
    if (body !== undefined) io.stdout(`\n${body}`);
    return 0;
  }
  const res = await (io.fetch ?? fetch)(base + path, { method, headers, body });
  io.stderr(`${res.status} ${res.statusText}`);
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) io.stderr(`retry-after: ${retryAfter}`);
  const text = await res.text();
  if (text) io.stdout(text);
  return res.ok ? 0 : 1;
}

function fail(io: Io, msg: string): number {
  io.stderr(`ops-hub: ${msg}`);
  return 1;
}
