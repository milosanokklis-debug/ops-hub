import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accessToken, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const KEY = `B${"A".repeat(86)}=`;
const SEALED = `B${"C".repeat(199)}`;
interface Cred { id: string; name: string; state: string; public_key: string | null; result: { ok: boolean; note: string } | null }

const status = async (r: Promise<Response>) => (await r).status;
const row = (o: Record<string, unknown>) => ({ checked_at: "2026-12-27T10:00:00Z", ...o });
const report = (d: TestDevice, planner = "expired") => deviceCall(d, "POST", "/connections", {
  connections: [
    row({ name: "planner-access", kind: "device_credential", state: planner }),
    row({ name: "hub-key", kind: "mcp_server", state: "expired", detail: "lane key: mcp.vendor.example" }),
    row({ name: "hub-login", kind: "mcp_server", state: "expired", detail: "lane login: mcp.vendor.example" }),
  ],
});
async function ready(): Promise<TestDevice> {
  const d = await makeDevice("hub");
  expect(await status(report(d))).toBe(200);
  return d;
}
const start = (d: TestDevice, name = "planner-access") => personCall("POST", "/credentials", { device: d.id, name });
const read = async (id: string) => (await (await personCall("GET", `/credentials/${id}`)).json()) as Cred;
const claim = (d: TestDevice) => deviceCall(d, "POST", "/commands/claim").then((r) => r.json() as Promise<Record<string, unknown>>);
const dev = (d: TestDevice, id: string, what: string, body: unknown = {}) => deviceCall(d, "POST", `/credentials/${id}/${what}`, body);
const send = (id: string, sealed: unknown = SEALED) => personCall("POST", `/credentials/${id}/sealed`, { sealed });
const stored = (id: string) => env.DB.prepare("SELECT sealed FROM sealed_credentials WHERE command_id = ?").bind(id).first("sealed");
async function opened() {
  const d = await ready();
  const { id } = (await (await start(d)).json()) as Cred;
  await claim(d);
  expect(await status(dev(d, id, "key", { public_key: KEY }))).toBe(200);
  return { d, id };
}
async function sent() {
  const o = await opened();
  expect(await status(send(o.id))).toBe(200);
  expect(await stored(o.id)).toBe(SEALED);
  return o;
}

const flagged = async (d: TestDevice, reason: string) => {
  const j = (await (await personCall("POST", "/jobs", { lane: "hub", repo: "milosanokklis-debug/ops-controller", path: ".", title: "t", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3" })).json()) as { id: string };
  expect(await status(deviceCall(d, "POST", `/jobs/${j.id}/flags`, { kind: "helpmee", reason }))).toBe(200);
  return j.id;
};
const cleared = (id: string) => env.DB.prepare("SELECT cleared_by FROM job_flags WHERE job_id = ? AND kind = 'helpmee'").bind(id).first("cleared_by");

describe("a credential for a device from the site (v3.110)", () => {
  it("public key to the owner, sealed text to the device once; no read ever returns the sealed text", async () => {
    const d = await ready();
    const c = (await (await start(d)).json()) as Cred;
    expect(c).toMatchObject({ state: "waiting", name: "planner-access", public_key: null, result: null });
    expect(((await (await start(d)).json()) as Cred).id).toBe(c.id);
    expect(await claim(d)).toMatchObject({ id: c.id, kind: "credential", connection: "planner-access" });
    expect(await status(send(c.id))).toBe(409);
    expect(await status(dev(d, c.id, "key", { public_key: KEY }))).toBe(200);
    expect(await read(c.id)).toMatchObject({ state: "open", public_key: KEY });

    const res = await send(c.id);
    expect(res.status).toBe(200);
    expect(await status(send(c.id))).toBe(409);
    const seen = [await res.text(), await (await personCall("GET", `/credentials/${c.id}`)).text(), await (await personCall("GET", "/commands")).text()];
    for (const s of seen) expect(s).not.toContain(SEALED);
    expect(await read(c.id)).toMatchObject({ state: "checking", public_key: null });
    const take = async () => ((await (await dev(d, c.id, "take")).json()) as { sealed: string | null }).sealed;
    expect(await take()).toBe(SEALED);
    expect(await stored(c.id)).toBeNull();
    expect(await take()).toBeNull();
    expect(await status(dev(d, c.id, "result", { ok: true, note: "stored" }))).toBe(200);
    expect(await read(c.id)).toMatchObject({ state: "done", result: { ok: true, note: "stored" } });
  });

  it("a second public key is refused", async () => {
    const { d, id } = await opened();
    expect(await status(dev(d, id, "key", { public_key: `BB${"A".repeat(85)}=` }))).toBe(409);
    expect((await read(id)).public_key).toBe(KEY);
  });

  it("cancel, finish and timeout delete the sealed text", async () => {
    const a = await sent();
    expect(await status(personCall("POST", `/credentials/${a.id}/cancel`, {}))).toBe(200);
    expect(await stored(a.id)).toBeNull();
    for (const w of ["take", "result"]) expect(await status(dev(a.d, a.id, w, w === "take" ? {} : { ok: true, note: "x" }))).toBe(409);

    const b = await sent();
    expect(await status(dev(b.d, b.id, "result", { ok: false, note: "the website refused it" }))).toBe(200);
    expect(await stored(b.id)).toBeNull();

    const t = await sent();
    await env.DB.prepare("UPDATE commands SET started_at = ? WHERE id = ?").bind(new Date(Date.now() - 16 * 60_000).toISOString(), t.id).run();
    await start(await ready());
    expect(await stored(t.id)).toBeNull();
    expect(await read(t.id)).toMatchObject({ state: "done", result: { ok: false } });
  });

  it("another device gets 403; a device starts, reads and sends nothing; a person posts no key and takes nothing", async () => {
    const { id } = await sent();
    const other = await ready();
    for (const [w, b] of [["key", { public_key: KEY }], ["take", {}], ["result", { ok: true, note: "x" }]] as const) expect(await status(dev(other, id, w, b)), w).toBe(403);
    expect(await status(deviceCall(other, "POST", "/credentials", { device: other.id, name: "planner-access" }))).toBe(404);
    expect(await status(deviceCall(other, "GET", `/credentials/${id}`))).toBe(404);
    expect(await status(dev(other, id, "sealed", { sealed: SEALED }))).toBe(404);
    expect(await status(personCall("POST", `/credentials/${id}/take`, {}))).toBe(404);
    expect(await stored(id)).toBe(SEALED);
  });

  it("only the owner starts, sends or cancels", async () => {
    const { d, id } = await opened();
    const other = await accessToken({ email: "someone@example.edu" });
    for (const [path, body] of [["/credentials", { device: d.id, name: "planner-access" }], [`/credentials/${id}/sealed`, { sealed: SEALED }], [`/credentials/${id}/cancel`, {}]] as const)
      expect(await status(personCall("POST", path, body, other)), path).toBe(403);
    expect((await read(id)).state).toBe("open");
  });

  it("takes only a reported credential or key server, a P-256 key and sealed text", async () => {
    const d = await ready();
    for (const name of ["hub-login", "nope"]) expect(await status(start(d, name)), name).toBe(404);
    expect(await status(start(d, "hub-key"))).toBe(200);
    expect(await status(start(d))).toBe(409);
    const o = await opened();
    for (const s of ["my-plain-secret", "", 5, `B${"C".repeat(100)}`, `${SEALED}\n`, `B${"C".repeat(12_003)}`]) expect(await status(send(o.id, s)), String(s).slice(0, 30)).toBe(422);
    const p = await ready();
    const { id } = (await (await start(p)).json()) as Cred;
    await claim(p);
    for (const k of ["", "x", `C${"A".repeat(86)}=`]) expect(await status(dev(p, id, "key", { public_key: k })), k).toBe(422);
  });

  it("the update result route names where it belongs", async () => {
    const { d, id } = await opened();
    const r = await deviceCall(d, "POST", `/commands/${id}/result`, { trigger: "command", status: "ok", device: "d", started_at: "a", finished_at: "b", summary: "s", repos: [], steps: [] });
    expect(r.status).toBe(409);
    expect(await r.text()).toContain("/credentials/:id/result");
  });

  it("a connected planner-access report clears only the helpmee its own device set", async () => {
    const [mine, other] = [await ready(), await ready()];
    const a = await flagged(mine, "connection planner-access: attachments");
    const rest = [await flagged(other, "connection planner-access: attachments"), await flagged(mine, "connection planner-access-2: x")];
    await report(mine, "connected");
    expect(await cleared(a)).toBe("hub");
    for (const id of rest) expect(await cleared(id)).toBeNull();
  });

  it("a stored value clears the ask also when the row said connected all along", async () => {
    for (const [name, ok] of [["planner-access", true], ["hub-key", true], ["planner-access", false]] as const) {
      const [d, other] = [await ready(), await ready()];
      await deviceCall(d, "POST", "/connections", { connections: [
        row({ name: "planner-access", kind: "device_credential", state: "connected" }),
        row({ name: "hub-key", kind: "mcp_server", state: "connected", detail: "lane key: mcp.vendor.example" }),
      ] });
      const job = await flagged(d, `connection ${name}: rotated`);
      const foreign = await flagged(other, "connection planner-access: attachments");
      const { id } = (await (await start(d, name)).json()) as Cred;
      await claim(d);
      expect(await status(dev(d, id, "result", { ok, note: "x" }))).toBe(200);
      expect(await cleared(job), name).toBe(ok ? "hub" : null);
      expect(await cleared(foreign)).toBeNull();
    }
  });

  it("the fix step of a credential and of a key server is the Connections page", async () => {
    const d = await ready();
    const all = (await (await personCall("GET", "/connections?lane=hub")).json()) as { device_id: string; name: string; fix: { text: string } }[];
    for (const name of ["planner-access", "hub-key"]) {
      const { text } = all.find((c) => c.device_id === d.id && c.name === name)!.fix;
      expect(text).toMatch(/Connections page/);
      expect(text).not.toContain("opsctl");
    }
  });
});
