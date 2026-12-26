import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const URL_OK = "https://claude.ai/oauth/authorize?code=true&state=s";
const CODE = "abcDEF123_-x#state456";
interface Login { id: string; state: string; url: string | null; result: { ok: boolean; note: string } | null }

async function ready(): Promise<TestDevice> {
  const d = await makeDevice("hub");
  await deviceCall(d, "POST", "/connections", { connections: [{ name: "claude-login", kind: "claude_login", state: "expired", checked_at: "2026-12-26T10:00:00Z" }] });
  return d;
}
const start = async (d: TestDevice) => (await (await personCall("POST", "/claude-logins", { device: d.id })).json()) as Login;
const read = async (id: string) => (await (await personCall("GET", `/claude-logins/${id}`)).json()) as Login;
const claim = (d: TestDevice) => deviceCall(d, "POST", "/commands/claim").then((r) => r.json() as Promise<{ id: string; kind: string }>);
async function opened() {
  const d = await ready();
  const l = await start(d);
  await claim(d);
  expect((await deviceCall(d, "POST", `/claude-logins/${l.id}/url`, { url: URL_OK })).status).toBe(200);
  return { d, id: l.id };
}
const status = async (r: Promise<Response>) => (await r).status;

describe("Claude sign-in from the site (v3.105)", () => {
  it("link to the owner, code to the device once, result to the owner; no code is ever shown or kept", async () => {
    const d = await ready();
    const l = await start(d);
    expect(l).toMatchObject({ state: "waiting", url: null, result: null });
    expect((await start(d)).id).toBe(l.id);
    expect(await status(personCall("POST", `/claude-logins/${l.id}/code`, { code: CODE }))).toBe(409);
    expect(await claim(d)).toMatchObject({ id: l.id, kind: "claude_login" });
    await deviceCall(d, "POST", `/claude-logins/${l.id}/url`, { url: URL_OK });
    expect(await read(l.id)).toMatchObject({ state: "open", url: URL_OK });
    const take = async () => ((await (await deviceCall(d, "POST", `/claude-logins/${l.id}/take-code`, {})).json()) as { code: string | null }).code;
    expect(await take()).toBeNull();

    const sent = await personCall("POST", `/claude-logins/${l.id}/code`, { code: ` ${CODE}\n` });
    expect(sent.status).toBe(200);
    expect(await sent.text()).not.toContain(CODE);
    expect(await status(personCall("POST", `/claude-logins/${l.id}/code`, { code: CODE }))).toBe(409);
    expect(await take()).toBe(CODE);
    expect(await take()).toBeNull();
    expect(await read(l.id)).toMatchObject({ state: "checking", url: null });

    expect(await status(deviceCall(d, "POST", `/claude-logins/${l.id}/result`, { ok: true, note: "signed in as a@x sk-ant-oat01-zzz" }))).toBe(200);
    const done = await read(l.id);
    expect(done).toMatchObject({ state: "done", result: { ok: true } });
    expect(done.result!.note).not.toContain("sk-ant");
    expect(await env.DB.prepare("SELECT url, code FROM claude_logins WHERE command_id = ?").bind(l.id).first()).toEqual({ url: null, code: null });
    expect((await start(d)).id).not.toBe(l.id);
  });

  it("refuses links that are not a Claude sign-in page", async () => {
    const d = await ready();
    const l = await start(d);
    await claim(d);
    for (const url of ["http://claude.ai/oauth/authorize", "https://claude.ai.evil.test/oauth/authorize", "https://claude.ai@evil.test/oauth/authorize", "https://claude.ai/other", "javascript:alert(1)", ""])
      expect(await status(deviceCall(d, "POST", `/claude-logins/${l.id}/url`, { url })), url).toBe(422);
    expect((await read(l.id)).state).toBe("waiting");
  });

  it("another device cannot touch it; a device cannot start or read one; a person cannot take the code", async () => {
    const { id } = await opened();
    const other = await ready();
    for (const [p, b] of [["url", { url: URL_OK }], ["take-code", {}], ["result", { ok: true, note: "x" }]] as const)
      expect(await status(deviceCall(other, "POST", `/claude-logins/${id}/${p}`, b))).toBe(403);
    expect(await status(deviceCall(other, "POST", "/claude-logins", { device: other.id }))).not.toBe(200);
    expect(await status(deviceCall(other, "GET", `/claude-logins/${id}`))).not.toBe(200);
    expect(await status(personCall("POST", `/claude-logins/${id}/take-code`, {}))).not.toBe(200);
    expect((await read(id)).state).toBe("open");
  });

  it("a cancel ends it: the device gets 409 and the row keeps nothing", async () => {
    const { d, id } = await opened();
    expect(await (await personCall("POST", `/claude-logins/${id}/cancel`, {})).json()).toMatchObject({ state: "done", result: { ok: false, note: "cancelled" } });
    expect(await status(deviceCall(d, "POST", `/claude-logins/${id}/take-code`, {}))).toBe(409);
    expect(await status(deviceCall(d, "POST", `/claude-logins/${id}/result`, { ok: true, note: "x" }))).toBe(409);
    expect(await status(personCall("POST", `/claude-logins/${id}/code`, { code: CODE }))).toBe(409);
  });

  it("busy, unknown and bad requests; it times out after 15 minutes", async () => {
    const d = await ready();
    await env.DB.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by) VALUES (?, 'update', ?, 'pending', ?, 'person:o')").bind(`u-${d.id}`, d.id, new Date().toISOString()).run();
    expect(await status(personCall("POST", "/claude-logins", { device: d.id }))).toBe(409);
    expect(await status(personCall("POST", "/claude-logins", { device: "nope" }))).toBe(404);
    expect(await status(personCall("GET", "/claude-logins/nope"))).toBe(404);
    const o = await opened();
    for (const code of ["", "short", "has space in it", 5]) expect(await status(personCall("POST", `/claude-logins/${o.id}/code`, { code }))).toBe(422);
    await env.DB.prepare("UPDATE commands SET started_at = ? WHERE id = ?").bind(new Date(Date.now() - 16 * 60_000).toISOString(), o.id).run();
    expect((await start(o.d)).id).not.toBe(o.id);
    expect(await read(o.id)).toMatchObject({ state: "done", result: { ok: false } });
  });
});
