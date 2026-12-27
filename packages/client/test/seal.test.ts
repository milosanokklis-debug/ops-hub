import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { seal, type SealFor } from "../src/seal.js";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const out = mkdtempSync(join(tmpdir(), "ops-hub-seal-"));
const FOR: SealFor = { command: "cmd-1", device: "dev-1", name: "planner-access" };
const VALUE = 'made-up "value"\nline two é';

beforeAll(() => {
  const tsc = fileURLToPath(new URL("../../../node_modules/typescript/bin/tsc", import.meta.url));
  const b = spawnSync(process.execPath, [tsc, "-p", join(pkg, "tsconfig.json"), "--outDir", out], { encoding: "utf8" });
  expect(b.status, b.stdout + b.stderr).toBe(0);
}, 60_000);

/** Runs `ops-hub sealed-receive`; `reply` turns its public key into what it gets on stdin. */
async function receive(reply: (publicKey: string) => Promise<string>) {
  const child = spawn(process.execPath, [join(out, "bin.js"), "sealed-receive"], { stdio: "pipe" });
  let [stdout, stderr] = ["", ""];
  child.stderr.on("data", (c: Buffer) => { stderr += c; });
  const key = new Promise<string>((ok) => child.stdout.on("data", (c: Buffer) => {
    stdout += c;
    if (stdout.includes("\n")) ok(stdout.split("\n")[0]);
  }));
  const closed = new Promise<number | null>((ok) => child.on("close", ok));
  child.stdin.end(await reply(await key));
  const code = await closed;
  return { code, stderr, value: stdout.split("\n").slice(1).join("\n") };
}

describe("a value sealed for one device (v3.110)", () => {
  it("opens in the CLI that made the key", async () => {
    let sealed = "";
    const r = await receive(async (key) => JSON.stringify({ ...FOR, sealed: (sealed = await seal(key, VALUE, FOR)) }));
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(r.value)).toBe(VALUE);
    expect(sealed).toMatch(/^B[A-Za-z0-9+/]{127,11998}={0,2}$/);
    expect(sealed).not.toContain(btoa("made-up"));
  });

  it.each([
    ["command", { command: "cmd-2" }], ["device", { device: "dev-2" }], ["name", { name: "hub-key" }],
  ])("does not open for another %s, and prints no value", async (_what, other) => {
    const r = await receive(async (key) => JSON.stringify({ ...FOR, ...other, sealed: await seal(key, VALUE, FOR) }));
    expect(r.code).toBe(1);
    expect(r.value).toBe("");
    expect(r.stderr).not.toContain("made-up");
  });

  it("does not open with a changed byte, for another key, or with nothing on stdin", async () => {
    const flip = (s: string) => btoa(Array.from(atob(s), (c, i, a) => (i === a.length - 1 ? String.fromCharCode(c.charCodeAt(0) ^ 1) : c)).join(""));
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const other = btoa(String.fromCharCode(...new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)));
    for (const reply of [
      async (key: string) => JSON.stringify({ ...FOR, sealed: flip(await seal(key, VALUE, FOR)) }),
      async () => JSON.stringify({ ...FOR, sealed: await seal(other, VALUE, FOR) }),
      async () => "",
    ]) expect(await receive(reply)).toMatchObject({ code: 1, value: "" });
  });

  it("the same value never seals to the same text, and seal.ts imports nothing from Node", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const key = btoa(String.fromCharCode(...new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)));
    expect(await seal(key, VALUE, FOR)).not.toBe(await seal(key, VALUE, FOR));
    expect(readFileSync(join(pkg, "src/seal.ts"), "utf8")).not.toMatch(/node:/);
  });
});
