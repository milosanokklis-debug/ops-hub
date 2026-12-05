import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";

function io(env: Record<string, string | undefined>) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { env, stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) } };
}

let server: Server | undefined;
afterEach(() => server?.close());

function serve(status: number): Promise<string> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      res.writeHead(req.url === "/health" ? status : 404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: status === 200 }));
    }).listen(0, "127.0.0.1", () => {
      const a = server!.address();
      resolve(`http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`);
    });
  });
}

describe("cli", () => {
  it("AC-2.4 health prints ok and exits 0 on 200", async () => {
    const url = await serve(200);
    const t = io({});
    expect(await run(["health", "--url", url], t.io)).toBe(0);
    expect(t.out.join("\n")).toMatch(/ok/);
  });

  it("AC-2.4 health exits non-zero on 503 and when nothing listens", async () => {
    const url = await serve(503);
    expect(await run(["health", "--url", url], io({}).io)).not.toBe(0);
    expect(await run(["health", "--url", "http://127.0.0.1:1"], io({}).io)).not.toBe(0);
  });

  it("AC-2.5 keygen with the file store prints the public key, writes a 0600 file it names, never prints the private key", async () => {
    const home = mkdtempSync(join(tmpdir(), "opshub-"));
    const t = io({ HOME: home, OPS_HUB_KEY_STORE: "file" });
    expect(await run(["keygen"], t.io)).toBe(0);
    const printed = t.out.join("\n") + t.err.join("\n");
    const pub = printed.match(/public key: ([A-Za-z0-9+/=]+)/)?.[1];
    expect(pub && Buffer.from(pub, "base64").length).toBe(32);
    const keyFile = join(home, ".config", "ops-hub", "device-key");
    expect(printed).toContain(keyFile);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    const priv = readFileSync(keyFile, "utf8").trim();
    expect(priv.length).toBeGreaterThan(40);
    expect(printed).not.toContain(priv);
  });

  it("AC-2.6 call --print shows the signed request and sends nothing", async () => {
    const home = mkdtempSync(join(tmpdir(), "opshub-"));
    const env = { HOME: home, OPS_HUB_KEY_STORE: "file", OPS_HUB_URL: "https://hub.example", OPS_HUB_DEVICE_ID: "dev-9" };
    expect(await run(["keygen"], io(env).io)).toBe(0);
    let sent = 0;
    const t = io(env);
    const code = await run(["call", "--print", "GET", "/tasks?status=open"], { ...t.io, fetch: (async () => { sent++; return new Response(); }) as typeof fetch });
    expect(code).toBe(0);
    expect(sent).toBe(0);
    const text = t.out.join("\n");
    expect(text).toContain("GET https://hub.example/d/v1/tasks?status=open");
    expect(text).toMatch(/X-Device-Id: dev-9/);
    expect(text).toMatch(/X-Signature: [A-Za-z0-9+/=]{80,}/);
  });

  it("v3.43 call prints a Retry-After header on stderr after the status line", async () => {
    const home = mkdtempSync(join(tmpdir(), "opshub-"));
    const env = { HOME: home, OPS_HUB_KEY_STORE: "file", OPS_HUB_URL: "https://hub.example", OPS_HUB_DEVICE_ID: "dev-9" };
    expect(await run(["keygen"], io(env).io)).toBe(0);
    const quota = { error: "d1_quota", detail: "daily D1 read limit reached; retry after 00:00 UTC" };
    const t = io(env);
    const code = await run(["call", "GET", "/jobs"], {
      ...t.io, fetch: (async () => new Response(JSON.stringify(quota), { status: 503, statusText: "Service Unavailable", headers: { "retry-after": "1200" } })) as typeof fetch,
    });
    expect(code).toBe(1);
    expect(t.err).toEqual(["503 Service Unavailable", "retry-after: 1200"]);
    expect(JSON.parse(t.out.join(""))).toEqual(quota);
    const ok = io(env);
    await run(["call", "GET", "/jobs"], { ...ok.io, fetch: (async () => new Response("[]", { status: 200, statusText: "OK" })) as typeof fetch });
    expect(ok.err).toEqual(["200 OK"]);
  });
});
