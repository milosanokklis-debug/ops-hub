import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { consoleCall, consoleTurn } from "./console-helpers";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Row { device_id: string; device_name: string; lane: string; name: string; kind: string; state: string; last_error: string | null; fix: { text: string; owner_only: boolean; url?: string } }

const at = "2026-12-16T10:00:00Z";
let work: TestDevice;
let hub: TestDevice;
let hub2: TestDevice;

const report = (d: TestDevice, items: Record<string, unknown>[]) => deviceCall(d, "POST", "/connections", { connections: items.map((i) => ({ checked_at: at, ...i })) });
const active = (d: TestDevice) => env.DB.prepare("SELECT kind, state, created_by FROM commands WHERE device_id = ? AND state IN ('pending', 'running')").bind(d.id).first();

describe("connections read, re-test and HELPMEE (v3.66)", () => {
  beforeAll(async () => {
    work = await makeDevice("work");
    hub = await makeDevice("hub");
    hub2 = await makeDevice("hub");
    await env.DB.prepare("UPDATE devices SET name = 'zeepo' WHERE id = ?").bind(hub.id).run();
    expect((await report(work, [
      { name: "claude.ai Figma", kind: "claude_ai_connector", state: "expired", last_error: "Needs authentication" },
      { name: "github:milo", kind: "github", state: "failing", detail: "milo" },
    ])).status).toBe(200);
    expect((await report(hub, [
      { name: "claude-login", kind: "claude_login", state: "expiring", detail: "me@example.edu" },
      { name: "plugin:kit-design:motion", kind: "mcp_server", state: "connected" },
    ])).status).toBe(200);
  });

  it("a person sees every lane, each row with its device, lane and an owner fix", async () => {
    const res = await personCall("GET", "/connections");
    expect(res.status).toBe(200);
    const rows = ((await res.json()) as Row[]).filter((r) => [work.id, hub.id].includes(r.device_id));
    expect(rows.map((r) => [r.lane, r.device_name, r.name, r.state])).toEqual([
      ["hub", "zeepo", "claude-login", "expiring"],
      ["hub", "zeepo", "plugin:kit-design:motion", "connected"],
      ["work", work.id, "claude.ai Figma", "expired"],
      ["work", work.id, "github:milo", "failing"],
    ]);
    for (const r of rows) expect(r.fix.owner_only).toBe(true);
    const fig = rows.find((r) => r.name === "claude.ai Figma")!;
    expect(fig.fix.url).toBe("https://claude.ai/settings/connectors");
    expect(rows.find((r) => r.kind === "github")!.fix.text).toContain("gh auth login -h github.com");
    expect(rows.find((r) => r.kind === "github")!.fix.text).toContain("milo");
    expect(rows.find((r) => r.kind === "claude_login")!.fix.text).toContain("claude auth login");
    expect(rows.find((r) => r.kind === "mcp_server")!.fix.text).toContain("/mcp");

    const lane = (await (await personCall("GET", "/connections?lane=work")).json()) as Row[];
    expect(lane.every((r) => r.lane === "work")).toBe(true);
    expect(lane.some((r) => r.device_id === work.id)).toBe(true);
    expect((await personCall("GET", "/connections?lane=moon")).status).toBe(422);
  });

  it("the hub-lane console reads only its lane; a work-lane device is 403 for its re-test and HELPMEE", async () => {
    const token = await consoleTurn(hub);
    const res = await consoleCall(hub, "GET", "/console/connections", undefined, token);
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Row[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.lane === "hub")).toBe(true);
    expect(rows[0].fix.text).toBeTruthy();

    expect((await consoleCall(hub, "POST", "/console/connections/test", { device: work.id }, token)).status).toBe(403);
    expect((await consoleCall(hub, "POST", `/console/connections/${work.id}/github%3Amilo/helpmee`, {}, token)).status).toBe(403);
    expect(await active(work)).toBeNull();
    expect((await consoleCall(hub, "GET", "/console/connections")).status).not.toBe(200);
  });

  it("a console re-test by device name queues one connections command; a device that never reported is skipped", async () => {
    const token = await consoleTurn(hub);
    const res = await consoleCall(hub, "POST", "/console/connections/test", { device: "zeepo" }, token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ queued: ["zeepo"], skipped: [] });
    expect(await active(hub)).toMatchObject({ kind: "connections", state: "pending", created_by: "console:hub" });

    const all = (await (await consoleCall(hub, "POST", "/console/connections/test", {}, token)).json()) as { queued: string[]; skipped: { device: string; reason: string }[] };
    expect(all.queued).not.toContain("zeepo");
    expect(all.skipped).toEqual(expect.arrayContaining([{ device: "zeepo", reason: "busy" }, { device: hub2.id, reason: "never reported" }]));
    expect(await active(hub2)).toBeNull();
    expect((await consoleCall(hub, "POST", "/console/connections/test", { device: "nope" }, token)).status).toBe(404);
  });

  it("a person re-tests a lane or one device; a pending update makes it busy", async () => {
    await env.DB.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by) VALUES ('upd-w', 'update', ?, 'pending', ?, 'person:o')").bind(work.id, at).run();
    const res = await personCall("POST", "/connections/test", { lane: "work", device: work.id });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ queued: [], skipped: [{ device: work.id, reason: "busy" }] });
    await env.DB.prepare("DELETE FROM commands WHERE id = 'upd-w'").run();
    expect(await (await personCall("POST", "/connections/test", { lane: "work", device: work.id })).json()).toEqual({ queued: [work.id], skipped: [] });
    expect(await active(work)).toMatchObject({ kind: "connections", created_by: "person:owner@example.edu" });
    expect((await personCall("POST", "/connections/test", { lane: "hub", device: work.id })).status).toBe(403);
    expect((await personCall("POST", "/connections/test", {})).status).toBe(422);
  });

  it("a connections command cannot be closed through /commands/:id/result (409); it times out after 15 minutes", async () => {
    const claim = await deviceCall(work, "POST", "/commands/claim");
    const cmd = (await claim.json()) as { id: string; kind: string };
    expect(cmd.kind).toBe("connections");
    const r = await deviceCall(work, "POST", `/commands/${cmd.id}/result`, {
      command_id: cmd.id, trigger: "command", device: "x", status: "ok", started_at: at, finished_at: at, repos: [], steps: [], summary: "x",
    });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { detail: string }).detail).toContain("POST /connections");
    await env.DB.prepare("UPDATE commands SET started_at = ? WHERE id = ?").bind(new Date(Date.now() - 16 * 60_000).toISOString(), cmd.id).run();
    await personCall("POST", "/connections/test", { lane: "work", device: work.id });
    expect(await env.DB.prepare("SELECT state FROM commands WHERE id = ?").bind(cmd.id).first("state")).toBe("done");
  });

  it("HELPMEE queues one warning with the fix text per connection state; person and own-lane console", async () => {
    const res = await personCall("POST", `/connections/${work.id}/claude.ai%20Figma/helpmee`, {});
    expect(res.status).toBe(200);
    const n = await env.DB.prepare("SELECT kind, title, body FROM notifications WHERE dedupe_key LIKE ?").bind(`connection:${work.id}:claude.ai Figma%`).all<{ kind: string; title: string; body: string }>();
    expect(n.results).toHaveLength(1);
    expect(n.results[0].kind).toBe("warning");
    expect(n.results[0].body).toContain("claude.ai > Settings > Connectors");
    await personCall("POST", `/connections/${work.id}/claude.ai%20Figma/helpmee`, {});
    expect(await env.DB.prepare("SELECT count(*) AS n FROM notifications WHERE dedupe_key LIKE ?").bind(`connection:${work.id}:claude.ai Figma%`).first("n")).toBe(1);
    expect((await personCall("POST", `/connections/${work.id}/nope/helpmee`, {})).status).toBe(404);

    const token = await consoleTurn(hub);
    expect((await consoleCall(hub, "POST", "/console/connections/zeepo/claude-login/helpmee", {}, token)).status).toBe(200);
  });

  it("HELPMEE on a device name two devices share is 409; their ids still work", async () => {
    const a = await makeDevice("personal");
    const b = await makeDevice("personal");
    await env.DB.prepare("UPDATE devices SET name = 'twin' WHERE id IN (?, ?)").bind(a.id, b.id).run();
    for (const d of [a, b]) await report(d, [{ name: "claude-login", kind: "claude_login", state: "expired" }]);
    expect((await personCall("POST", "/connections/twin/claude-login/helpmee", {})).status).toBe(409);
    expect((await personCall("POST", `/connections/${b.id}/claude-login/helpmee`, {})).status).toBe(200);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM notifications WHERE dedupe_key LIKE ?").bind(`connection:${b.id}:claude-login:%`).first("n")).toBe(1);
  });
  it("a device cannot read the person list: GET /d/v1/connections is refused", async () => {
    const r = await deviceCall(work, "GET", "/connections");
    expect(r.status).toBe(404);
  });

  it("a pending connections command older than 15 minutes expires, so it never blocks an update", async () => {
    const d = await makeDevice("work");
    expect((await report(d, [{ name: "claude-login", kind: "claude_login", state: "connected" }])).status).toBe(200);
    await personCall("POST", "/connections/test", { lane: "work", device: d.id });
    expect(await active(d)).toMatchObject({ kind: "connections", state: "pending" });
    await env.DB.prepare("UPDATE commands SET created_at = ? WHERE device_id = ?").bind(new Date(Date.now() - 16 * 60_000).toISOString(), d.id).run();
    const r = await personCall("POST", "/commands", { kind: "update", devices: [d.id] });
    expect(r.status).toBe(200);
    expect(await active(d)).toMatchObject({ kind: "update", state: "pending" });
  });
});

describe("connections per account and personal agents (v3.71)", () => {
  let d: TestDevice;
  let pc: TestDevice;
  type AccRow = Row & { account: string | null; source: string };
  beforeAll(async () => {
    d = await makeDevice("personal");
    pc = await makeDevice("personal");
    await report(d, [
      { name: "claude-login", kind: "claude_login", state: "connected", detail: "a@x", account: "a@x" },
      { name: "github:l1", kind: "github", state: "connected", detail: "l1", account: "l1" },
    ]);
    await deviceCall(d, "POST", "/connections", { source: "ops-pc", connections: [
      { name: "email:uni", kind: "personal_agent", state: "expired", account: "u@y", checked_at: at },
      { name: "canvas:school", kind: "personal_agent", state: "expired", account: "school", checked_at: at },
    ] });
    await deviceCall(pc, "POST", "/connections", { source: "ops-pc", connections: [{ name: "canvas:default", kind: "personal_agent", state: "connected", account: "default", checked_at: at }] });
  });

  it("GET returns each row with its own account and source, ordered by account, with a fix per kind", async () => {
    const rows = ((await (await personCall("GET", "/connections?lane=personal")).json()) as AccRow[]).filter((r) => r.device_id === d.id);
    expect(rows.map((r) => [r.account, r.name, r.source])).toEqual([
      ["a@x", "claude-login", "opsctl"],
      ["l1", "github:l1", "opsctl"],
      ["school", "canvas:school", "ops-pc"],
      ["u@y", "email:uni", "ops-pc"],
    ]);
    const fix = (n: string) => rows.find((r) => r.name === n)!.fix.text;
    expect(fix("email:uni")).toContain("ops-pc email login uni");
    expect(fix("email:uni")).toContain("u@y");
    expect(fix("canvas:school")).toContain("ops-pc canvas login school");
    expect(fix("claude-login")).toContain("a@x");
    expect(fix("github:l1")).toContain("l1");
    expect(JSON.stringify(rows)).not.toMatch(/token|ghp_|sk-ant/i);
  });

  it("re-test skips a device with only ops-pc rows and creates no command for it", async () => {
    const res = (await (await personCall("POST", "/connections/test", { lane: "personal", device: pc.id })).json()) as unknown;
    expect(res).toEqual({ queued: [], skipped: [{ device: pc.id, reason: "personal agents: run ops-pc connections --report" }] });
    expect(await active(pc)).toBeNull();
    expect(await (await personCall("POST", "/connections/test", { lane: "personal", device: d.id })).json()).toEqual({ queued: [d.id], skipped: [] });
  });

  it("HELPMEE on a personal agent queues one warning with its fix", async () => {
    expect((await personCall("POST", `/connections/${d.id}/email%3Auni/helpmee`, {})).status).toBe(200);
    const n = await env.DB.prepare("SELECT body FROM notifications WHERE dedupe_key LIKE ?").bind(`connection:${d.id}:email:uni:%`).all<{ body: string }>();
    expect(n.results).toHaveLength(1);
    expect(n.results[0].body).toContain("ops-pc email login uni");
  });
});
