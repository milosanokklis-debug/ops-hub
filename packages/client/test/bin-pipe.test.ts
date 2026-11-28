import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";

// The CLI must not process.exit() after writing: on a pipe that cut output at 64 KiB.
const pkg = fileURLToPath(new URL("..", import.meta.url));
const out = mkdtempSync(join(tmpdir(), "ops-hub-bin-"));
const body = JSON.stringify({ jobs: Array.from({ length: 3000 }, (_, i) => ({ id: i, pad: "x".repeat(80) })) });
let server: ReturnType<typeof createServer>;
let url = "";

beforeAll(async () => {
  const tsc = fileURLToPath(new URL("../../../node_modules/typescript/bin/tsc", import.meta.url));
  const b = spawnSync(process.execPath, [tsc, "-p", join(pkg, "tsconfig.json"), "--outDir", out], { encoding: "utf8" });
  expect(b.status, b.stdout + b.stderr).toBe(0);
  server = createServer((_q, r) => r.writeHead(200, { "content-type": "application/json" }).end(body));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 60_000);
afterAll(() => server?.close());

test("more than 200 KB on a pipe arrives whole", async () => {
  expect(body.length).toBeGreaterThan(200_000);
  const child = spawn(process.execPath, [join(out, "bin.js"), "call", "GET", "/health", "--url", url], { stdio: ["ignore", "pipe", "pipe"] });
  const chunks: Buffer[] = [];
  child.stdout.on("data", async (c: Buffer) => {
    chunks.push(c);
    child.stdout.pause(); // a slow reader, so the pipe backs up
    setTimeout(() => child.stdout.resume(), 5);
  });
  const code = await new Promise<number | null>((ok) => child.on("close", ok));
  const text = Buffer.concat(chunks).toString("utf8");
  expect(code).toBe(0);
  expect(text.length).toBe(body.length + 1);
  expect(JSON.parse(text)).toEqual(JSON.parse(body));
}, 30_000);
