import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

const at = "2026-12-16T10:00:00Z";
const item = (o: Record<string, unknown> = {}) => ({ name: "claude.ai Figma", kind: "claude_ai_connector", state: "connected", checked_at: at, ...o });
const rows = (device: string) =>
  env.DB.prepare("SELECT name, kind, state, detail, last_error, checked_at, changed_at FROM connections WHERE device_id = ? ORDER BY name").bind(device).all().then((r) => r.results);

describe("POST /d/v1/connections (v3.66 device report)", () => {
  it("stores the caller device's set with last_error scrubbed, and leaves other devices alone", async () => {
    const a = await makeDevice("work");
    const b = await makeDevice("work");
    expect((await deviceCall(b, "POST", "/connections", { connections: [item()] })).status).toBe(200);
    const before = await rows(b.id);

    const err = "gh auth: " + "ghp_" + "abc123DEF456ghi789" + " rejected; header Bearer xyz.abc; token=s3cr3t sk-ant-api03-zzz and " + "a1".repeat(20);
    const res = await deviceCall(a, "POST", "/connections", {
      connections: [item({ name: "github:me", kind: "github", state: "failing", detail: "me", last_error: err }), item({ state: "expired", last_error: "x".repeat(1000) })],
    });
    expect(res.status).toBe(200);
    const got = await rows(a.id);
    expect(got).toHaveLength(2);
    const gh = got.find((r) => r.name === "github:me")!;
    expect(gh).toMatchObject({ kind: "github", state: "failing", detail: "me", checked_at: "2026-12-16T10:00:00.000Z" });
    expect(gh.last_error).toContain("[redacted]");
    for (const s of ["ghp_", "xyz", "s3cr3t", "sk-ant", "a1a1a1"]) expect(gh.last_error).not.toContain(s);
    expect(String(got.find((r) => r.name === "claude.ai Figma")!.last_error).length).toBeLessThanOrEqual(300);
    expect(await rows(b.id)).toEqual(before);
  });

  it("replaces the set: an unsent row is deleted, changed_at moves only when the state changes", async () => {
    const d = await makeDevice("hub");
    await deviceCall(d, "POST", "/connections", { connections: [item(), item({ name: "claude-login", kind: "claude_login" })] });
    const first = (await rows(d.id)).find((r) => r.name === "claude.ai Figma")!;
    await deviceCall(d, "POST", "/connections", { connections: [item({ checked_at: "2026-12-16T11:00:00Z" })] });
    let got = await rows(d.id);
    expect(got.map((r) => r.name)).toEqual(["claude.ai Figma"]);
    expect(got[0]).toMatchObject({ checked_at: "2026-12-16T11:00:00.000Z", changed_at: first.changed_at });
    await new Promise((r) => setTimeout(r, 5));
    await deviceCall(d, "POST", "/connections", { connections: [item({ state: "expired", checked_at: "2026-12-16T12:00:00Z" })] });
    got = await rows(d.id);
    expect(got[0].state).toBe("expired");
    expect(got[0].changed_at).not.toBe(first.changed_at);
  });

  it("closes this device's connections command; another device's command stays", async () => {
    const d = await makeDevice("personal");
    const o = await makeDevice("personal");
    await env.DB.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by, started_at) VALUES ('cc-1', 'connections', ?, 'running', ?, 'person:o', ?), ('cc-2', 'connections', ?, 'running', ?, 'person:o', ?)")
      .bind(d.id, at, at, o.id, at, at).run();
    expect((await deviceCall(d, "POST", "/connections", { connections: [], command_id: "cc-2" })).status).toBe(200);
    expect((await deviceCall(d, "POST", "/connections", { connections: [], command_id: "cc-1" })).status).toBe(200);
    const st = await env.DB.prepare("SELECT id, state FROM commands WHERE id IN ('cc-1', 'cc-2') ORDER BY id").all();
    expect(st.results).toEqual([{ id: "cc-1", state: "done" }, { id: "cc-2", state: "running" }]);
  });

  it("refuses bad bodies: an unknown state, too many items, a duplicate name, an extra key; persons cannot post", async () => {
    const d = await makeDevice("work");
    const post = (body: unknown) => deviceCall(d, "POST", "/connections", body).then((r) => r.status);
    expect(await post({ connections: [item({ state: "ok" })] })).toBe(422);
    expect(await post({ connections: Array.from({ length: 51 }, (_, i) => item({ name: `n${i}` })) })).toBe(422);
    expect(await post({ connections: [item(), item()] })).toBe(422);
    expect(await post({ connections: [item({ token: "x" })] })).toBe(422);
    expect(await post({ connections: [], extra: 1 })).toBe(422);
    expect((await personCall("POST", "/connections", { connections: [] })).status).toBe(404);
  });

  it("caps a very long last_error instead of refusing it, redacts token: and JSON token forms, and refuses a secret-looking name", async () => {
    const d = await makeDevice("work");
    const err = 'token: abc12 and {"access_token":"zz9"} ' + "e".repeat(20_000);
    expect((await deviceCall(d, "POST", "/connections", { connections: [item({ last_error: err })] })).status).toBe(200);
    const [r] = await rows(d.id);
    expect(String(r.last_error).length).toBeLessThanOrEqual(300);
    expect(r.last_error).not.toContain("abc12");
    expect(r.last_error).not.toContain("zz9");
    expect((await deviceCall(d, "POST", "/connections", { connections: [item({ name: "github:ghp_abc123" })] })).status).toBe(422);
  });
  it("redacts cookies, Authorization headers and URLs with credentials", async () => {
    const d = await makeDevice("work");
    const err = "Cookie: sess=abc9; Authorization: Basic dXNlcjpw at https://user:pw7@host.example/x";
    expect((await deviceCall(d, "POST", "/connections", { connections: [item({ last_error: err })] })).status).toBe(200);
    const [r] = await rows(d.id);
    for (const bad of ["abc9", "dXNlcjpw", "pw7"]) expect(r.last_error).not.toContain(bad);
  });

  it("an ops-pc report replaces only its own rows; opsctl rows on the device stay, and the reverse", async () => {
    const d = await makeDevice("personal");
    const src = (device: string) => env.DB.prepare("SELECT name, kind, account, source FROM connections WHERE device_id = ? ORDER BY name").bind(device).all().then((r) => r.results);
    await deviceCall(d, "POST", "/connections", { connections: [item({ name: "A", kind: "github", account: "l1" }), item({ name: "B" })] });
    const pc = { name: "canvas:default", kind: "personal_agent", state: "connected", account: "school", checked_at: at };
    expect((await deviceCall(d, "POST", "/connections", { source: "ops-pc", connections: [pc] })).status).toBe(200);
    expect(await src(d.id)).toEqual([
      { name: "A", kind: "github", account: "l1", source: "opsctl" },
      { name: "B", kind: "claude_ai_connector", account: null, source: "opsctl" },
      { name: "canvas:default", kind: "personal_agent", account: "school", source: "ops-pc" },
    ]);
    await deviceCall(d, "POST", "/connections", { source: "opsctl", connections: [item({ name: "A", kind: "github", account: "l1" })] });
    expect((await src(d.id)).map((r) => r.name)).toEqual(["A", "canvas:default"]);
    expect((await deviceCall(d, "POST", "/connections", { source: "ops-pc", connections: [] })).status).toBe(200);
    expect((await src(d.id)).map((r) => r.name)).toEqual(["A"]);
  });

  it("an ops-pc report cannot overwrite an opsctl row of the same name; a bad source is refused", async () => {
    const d = await makeDevice("personal");
    await deviceCall(d, "POST", "/connections", { connections: [item({ name: "A", state: "connected" })] });
    await deviceCall(d, "POST", "/connections", { source: "ops-pc", connections: [item({ name: "A", state: "expired" })] });
    expect(await env.DB.prepare("SELECT state, source FROM connections WHERE device_id = ?").bind(d.id).all().then((r) => r.results)).toEqual([{ state: "connected", source: "opsctl" }]);
    expect((await deviceCall(d, "POST", "/connections", { source: "moon", connections: [] })).status).toBe(422);
  });

  it("refuses a personal_agent name that is not canvas:<label> or email:<label>", async () => {
    const d = await makeDevice("personal");
    const pa = (name: string) => ({ name, kind: "personal_agent", state: "connected", checked_at: at });
    for (const bad of ["personal", "canvas:", "slides:x", "canvas:x; rm -rf ~", "email:a b"])
      expect((await deviceCall(d, "POST", "/connections", { source: "ops-pc", connections: [pa(bad)] })).status, bad).toBe(422);
    expect((await deviceCall(d, "POST", "/connections", { source: "ops-pc", connections: [pa("canvas:uni_2"), pa("email:School-1")] })).status).toBe(200);
  });

  it("stores account scrubbed", async () => {
    const d = await makeDevice("work");
    const tok = "ghp_" + "abc123DEF456ghi789";
    expect((await deviceCall(d, "POST", "/connections", { connections: [item({ account: `me ${tok}` })] })).status).toBe(200);
    const acc = String(await env.DB.prepare("SELECT account FROM connections WHERE device_id = ?").bind(d.id).first("account"));
    expect(acc).toContain("[redacted]");
    expect(acc).not.toContain("abc123");
  });

  it("v3.107: a server that turns connected clears its lane's helpmee, and only that one", async () => {
    const d = await makeDevice("hub");
    const fake = (state: string) => item({ name: "hub-fake", kind: "mcp_server", state });
    const repo = (lane: string) => (lane === "hub" ? "milosanokklis-debug/ops-controller" : "owner/x");
    const flagged = async (lane: string, reason: string) => {
      const j = (await (await personCall("POST", "/jobs", { lane, repo: repo(lane), path: ".", title: "t", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3" })).json()) as { id: string };
      expect((await personCall("POST", `/jobs/${j.id}/flags`, { kind: "helpmee", reason })).status).toBe(200);
      return j.id;
    };
    const cleared = async (id: string) => env.DB.prepare("SELECT cleared_by FROM job_flags WHERE job_id = ? AND kind = 'helpmee'").bind(id).first("cleared_by");
    const mine = await flagged("hub", "connection hub-fake: sign in");
    const others = [await flagged("work", "connection hub-fake: sign in"), await flagged("hub", "connection hub-fake-2: sign in"), await flagged("hub", "please check connection hub-fake: sign in")];

    await deviceCall(d, "POST", "/connections", { connections: [fake("expired")] });
    expect(await cleared(mine)).toBeNull();
    await deviceCall(d, "POST", "/connections", { connections: [item({ name: "hub-fake", kind: "claude_ai_connector" })] });
    expect(await cleared(mine)).toBeNull();
    await deviceCall(d, "POST", "/connections", { connections: [fake("expired")] });
    await deviceCall(d, "POST", "/connections", { connections: [fake("connected")] });
    expect(await cleared(mine)).toBe("hub");
    for (const id of others) expect(await cleared(id)).toBeNull();
    const flag = await env.DB.prepare("SELECT id FROM job_flags WHERE job_id = ?").bind(mine).first("id");
    expect(await env.DB.prepare("SELECT actor FROM events WHERE type = 'flag.cleared' AND subject_id = ?").bind(flag).all().then((r) => r.results)).toEqual([{ actor: "hub" }]);
  });

  it("v3.107: a report that stays connected clears nothing", async () => {
    const d = await makeDevice("hub");
    const up = { connections: [item({ name: "hub-up", kind: "mcp_server", state: "connected" })] };
    await deviceCall(d, "POST", "/connections", up);
    const j = (await (await personCall("POST", "/jobs", { lane: "hub", repo: "milosanokklis-debug/ops-controller", path: ".", title: "t", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3" })).json()) as { id: string };
    await personCall("POST", `/jobs/${j.id}/flags`, { kind: "helpmee", reason: "connection hub-up: sign in" });
    await new Promise((r) => setTimeout(r, 5));
    await deviceCall(d, "POST", "/connections", up);
    expect(await env.DB.prepare("SELECT cleared_at FROM job_flags WHERE job_id = ?").bind(j.id).first("cleared_at")).toBeNull();
  });
});
