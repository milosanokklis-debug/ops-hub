import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const LINK = "https://auth.vendor.example/authorize?client_id=c&state=s";
const CALLBACK = "http://localhost:41234/callback?code=one-time-c0de&state=s";
interface Login { id: string; state: string; url: string | null; connection: string | null; result: { ok: boolean; note: string } | null }

const status = async (r: Promise<Response>) => (await r).status;
const row = (o: Record<string, unknown>) => ({ checked_at: "2026-12-27T10:00:00Z", ...o });
async function ready(): Promise<TestDevice> {
  const d = await makeDevice("hub");
  await deviceCall(d, "POST", "/connections", {
    connections: [
      row({ name: "claude-login", kind: "claude_login", state: "connected" }),
      row({ name: "hub-fake", kind: "mcp_server", state: "expired", detail: "lane login: mcp.vendor.example" }),
    ],
  });
  return d;
}
const start = (d: TestDevice, connection = "hub-fake") => personCall("POST", "/claude-logins", { device: d.id, connection });
const read = async (id: string) => (await (await personCall("GET", `/claude-logins/${id}`)).json()) as Login;
const claim = (d: TestDevice) => deviceCall(d, "POST", "/commands/claim").then((r) => r.json() as Promise<Record<string, unknown>>);
const postUrl = (d: TestDevice, id: string, url: string) => status(deviceCall(d, "POST", `/claude-logins/${id}/url`, { url }));
const send = (id: string, code: unknown) => personCall("POST", `/claude-logins/${id}/code`, { code });
async function opened() {
  const d = await ready();
  const { id } = (await (await start(d)).json()) as Login;
  await claim(d);
  expect(await postUrl(d, id, LINK)).toBe(200);
  return { d, id };
}

describe("MCP server sign-in from the site (v3.107)", () => {
  it("link to the owner, callback address to the device once; no person route ever returns it", async () => {
    const d = await ready();
    const res = await start(d);
    expect(res.status).toBe(200);
    const l = (await res.json()) as Login;
    expect(l).toMatchObject({ state: "waiting", url: null, connection: "hub-fake", result: null });
    expect(((await (await start(d)).json()) as Login).id).toBe(l.id);
    expect(await claim(d)).toMatchObject({ id: l.id, kind: "mcp_login", connection: "hub-fake" });
    expect(await postUrl(d, l.id, LINK)).toBe(200);
    expect(await read(l.id)).toMatchObject({ state: "open", url: LINK, connection: "hub-fake" });

    const sent = await send(l.id, ` ${CALLBACK}\n`);
    expect(sent.status).toBe(200);
    const take = async () => ((await (await deviceCall(d, "POST", `/claude-logins/${l.id}/take-code`, {})).json()) as { code: string | null }).code;
    const seen = [await sent.text(), await (await personCall("GET", `/claude-logins/${l.id}`)).text(), await (await personCall("GET", "/commands")).text()];
    expect(await take()).toBe(CALLBACK);
    expect(await take()).toBeNull();
    expect(await status(deviceCall(d, "POST", `/claude-logins/${l.id}/result`, { ok: true, note: "hub-fake is connected" }))).toBe(200);
    seen.push(await (await personCall("GET", `/claude-logins/${l.id}`)).text());
    for (const s of seen) expect(s).not.toContain("one-time-c0de");
    expect(await read(l.id)).toMatchObject({ state: "done", result: { ok: true } });
    expect(await env.DB.prepare("SELECT url, code FROM claude_logins WHERE command_id = ?").bind(l.id).first()).toEqual({ url: null, code: null });
  });

  it("404 for a connection this device did not report as an MCP server", async () => {
    const d = await ready();
    const other = await makeDevice("personal");
    await deviceCall(other, "POST", "/connections", { connections: [row({ name: "claude-login", kind: "claude_login", state: "connected" })] });
    for (const [dev, name] of [[d, "hub-other"], [d, "claude-login"], [other, "hub-fake"]] as const) expect(await status(start(dev, name)), name).toBe(404);
    expect(await status(personCall("POST", "/claude-logins", { device: d.id, connection: 5 }))).toBe(422);
  });

  it("takes only a localhost callback address with a port and a code", async () => {
    const { id } = await opened();
    for (const code of [
      "http://evil.example:41234/callback?code=x", "http://localhost.evil.example:1/callback?code=x", "http://localhost/callback?code=x",
      "https://localhost:41234/callback?code=x", "http://localhost:41234/callback?state=x", "http://localhost:41234/callback?code=",
      "http://u:p@localhost:41234/callback?code=x", "http://localhost:41234/callback?code=x\nrm", "abcDEF123_-x#state456", 5,
      `http://localhost:41234/callback?code=${"x".repeat(4000)}`,
    ]) expect(await status(send(id, code)), String(code).slice(0, 80)).toBe(422);
    expect((await read(id)).state).toBe("open");
    expect(await status(send(id, "http://127.0.0.1:5/cb?code=x"))).toBe(200);
  });

  it("takes only an https link without credentials or port", async () => {
    const d = await ready();
    const { id } = (await (await start(d)).json()) as Login;
    await claim(d);
    for (const url of ["http://auth.vendor.example/a", "https://u:p@vendor.example/a", "https://vendor.example:8443/a", "javascript:alert(1)", ""]) expect(await postUrl(d, id, url), url).toBe(422);
    expect((await read(id)).state).toBe("waiting");
  });

  it("the Claude kind keeps its own checks, and the two never answer for each other", async () => {
    const d = await ready();
    const l = (await (await personCall("POST", "/claude-logins", { device: d.id })).json()) as Login;
    expect(l.connection).toBeNull();
    expect(await status(start(d))).toBe(409);
    expect(await claim(d)).toMatchObject({ kind: "claude_login" });
    expect(await postUrl(d, l.id, LINK)).toBe(422);
    expect(await postUrl(d, l.id, "https://claude.ai/oauth/authorize?state=s")).toBe(200);
    expect(await status(send(l.id, CALLBACK))).toBe(422);
    const m = await opened();
    expect(await status(personCall("POST", "/claude-logins", { device: m.d.id }))).toBe(409);
  });

  it("times out after 15 minutes, and the update result route names where it belongs", async () => {
    const { d, id } = await opened();
    const r = await deviceCall(d, "POST", `/commands/${id}/result`, { trigger: "command", status: "ok", device: "d", started_at: "a", finished_at: "b", summary: "s", repos: [], steps: [] });
    expect(r.status).toBe(409);
    expect(await r.text()).toContain("/claude-logins/:id/result");
    await env.DB.prepare("UPDATE commands SET started_at = ? WHERE id = ?").bind(new Date(Date.now() - 16 * 60_000).toISOString(), id).run();
    expect(((await (await start(d)).json()) as Login).id).not.toBe(id);
    expect(await read(id)).toMatchObject({ state: "done", result: { ok: false } });
  });

  it("a lane server's fix step says where to sign in, which command takes a key, or to test again", async () => {
    const fixes = async (lane: "hub" | "personal") => {
      const d = await makeDevice(lane);
      await deviceCall(d, "POST", "/connections", {
        connections: ["login", "key", "open"].map((k) => row({ name: `${lane}-${k}`, kind: "mcp_server", state: "expired", detail: `lane ${k}: mcp.vendor.example` }))
          .concat([row({ name: "shared", kind: "mcp_server", state: "expired" })]),
      });
      const all = (await (await personCall("GET", `/connections?lane=${lane}`)).json()) as { device_id: string; name: string; fix: { text: string } }[];
      return Object.fromEntries(all.filter((c) => c.device_id === d.id).map((c) => [c.name, c.fix.text]));
    };
    const hub = await fixes("hub");
    expect(hub["hub-login"]).toMatch(/sign in .*Connections page/i);
    expect(hub["hub-key"]).toContain("`OPSCTL_INSTANCE=hub opsctl connections key hub-key`");
    expect(hub["hub-open"]).toMatch(/re-test/i);
    expect(hub["shared"]).toContain("/mcp");
    expect((await fixes("personal"))["personal-key"]).toContain("`opsctl connections key personal-key`");
  });
});
