import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditorsLoop } from "../src/loops/auditors";
import { managedModeRoutes } from "../src/routes/managed-mode";
import { consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { accessToken, call, countRows, deviceCall, makeDevice, personCall, personReq } from "./helpers";
import { body, newProject, type Project } from "./project-helpers";
import { clearReadiness, readManagedMode, readyHub, serviceToken } from "./readiness-helpers";

type P = Project & { mode: string };
const PATH = "/managed-mode";
const put = (b: unknown, token?: string) => personCall("PUT", PATH, b, token);
const EARLY = { default_mode: "managed", confirm_not_ready: true };
const current = async () => (await readManagedMode()).default_mode;
const modeOf = async (id: string) => ((await (await personCall("GET", `/projects/${id}`)).json()) as P).mode;
const created = async (extra: Record<string, unknown> = {}) => (await newProject(extra)) as P;
const events = async () => (await env.DB.prepare("SELECT actor, data FROM events WHERE type = 'settings.default_project_mode' ORDER BY id").all<{ actor: string; data: string }>()).results.map((e) => ({ actor: e.actor, ...(JSON.parse(e.data) as object) }));

const site = env.OWNER_SITE_CLIENT_IDS;
beforeEach(async () => {
  await resetConsoles();
  await clearReadiness();
});
afterEach(() => {
  env.OWNER_SITE_CLIENT_IDS = site;
});

describe("who may switch the default mode (contract v3.118)", () => {
  it("a device, which is what an agent and a PM are, and a lane console have no such route", async () => {
    for (const lane of ["personal", "work", "hub"] as const) {
      const d = await makeDevice(lane);
      expect([403, 404], lane).toContain((await deviceCall(d, "PUT", PATH, EARLY)).status);
      expect([403, 404], lane).toContain((await consoleCall(d, "PUT", PATH, EARLY, await consoleTurn(d))).status);
      expect([403, 404], lane).toContain((await consoleCall(d, "PUT", `/console${PATH}`, EARLY, await consoleTurn(d))).status);
    }
    expect([await current(), await events()]).toEqual(["classic", []]);
  });

  it("the Concierge has no such route, in any lane", async () => {
    const hub = await makeDevice("hub");
    expect((await personCall("POST", "/consoles/concierge/messages", { text: "switch it" })).status).toBe(201);
    const { token } = (await (await consoleCall(hub, "POST", "/console/claim", { console: "concierge" })).json()) as { token: string };
    for (const path of [PATH, `/concierge${PATH}`, `/concierge/work${PATH}`, `/console/concierge/work${PATH}`]) expect([401, 403, 404], path).toContain((await consoleCall(hub, "PUT", path, EARLY, token)).status);
    expect(await current()).toBe("classic");
  });

  it("another person and a service token are 403, also with a forwarded owner header", async () => {
    for (const t of [await accessToken({ email: "other@example.edu" }), await serviceToken("other.access")]) {
      const r = await put(EARLY, t);
      expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([403, "forbidden"]);
      const req = await personReq("PUT", PATH, EARLY, t);
      req.headers.set("X-Owner-Access-Jwt", "unverifiable");
      expect((await call(req)).status).toBe(403);
    }
    expect([await current(), await events()]).toEqual(["classic", []]);
  });

  it("the guard itself refuses a console, whoever started its turn", async () => {
    const { handler } = managedModeRoutes.find((r) => r.method === "PUT")!;
    const c = { env, body: JSON.stringify(EARLY), url: new URL("https://hub.test/v1/managed-mode"), params: [], now: Date.now(), waitUntil: () => {} };
    await expect(handler({ ...c, caller: { kind: "person", actor: "console:work", lane: null, ownerVerified: true, console: true } })).rejects.toMatchObject({ status: 403 });
    expect(await current()).toBe("classic");
  });

  it("the owner and the owner's site may, and each change is one event", async () => {
    const r = await put(EARLY);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ default_mode: "managed", ready: false });
    env.OWNER_SITE_CLIENT_IDS = "site.access";
    expect((await put({ default_mode: "classic" }, await serviceToken("site.access"))).status).toBe(200);
    expect(await current()).toBe("classic");
    expect(await events()).toEqual([
      { actor: "person:owner@example.edu", from: "classic", to: "managed", confirmed_not_ready: true },
      { actor: "service:site.access", from: "managed", to: "classic", confirmed_not_ready: false },
    ]);
  });

  it("PUT /settings cannot set it", async () => {
    for (const b of [{ default_mode: "managed" }, { default_project_mode: "managed" }]) expect((await personCall("PUT", "/settings", b)).status).toBe(422);
    expect(await current()).toBe("classic");
  });
});

describe("the confirmation", () => {
  it("switching early is 409 not_ready without it, and writes nothing", async () => {
    const before = (await events()).length;
    for (const b of [{ default_mode: "managed" }, { default_mode: "managed", confirm_not_ready: false }]) {
      const r = await put(b);
      expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([409, "not_ready"]);
    }
    expect([await current(), (await events()).length]).toEqual(["classic", before]);
  });

  it("a ready hub needs none, and switching back never does", async () => {
    await readyHub();
    expect((await put({ default_mode: "managed" })).status).toBe(200);
    expect((await events()).at(-1)).toMatchObject({ to: "managed", confirmed_not_ready: false });
    await clearReadiness();
    await put(EARLY);
    expect((await put({ default_mode: "classic" })).status).toBe(200);
  });

  it("the value it already has is 200 and writes nothing, without a confirmation", async () => {
    await put(EARLY);
    const before = (await events()).length;
    expect((await put({ default_mode: "managed" })).status).toBe(200);
    await put({ default_mode: "classic" });
    expect((await put({ default_mode: "classic" })).status).toBe(200);
    expect((await events()).length).toBe(before + 1);
  });

  it("a bad body is 422", async () => {
    for (const b of [{}, { default_mode: "other" }, { default_mode: null }, { default_mode: "managed", confirm_not_ready: "yes" }, { default_mode: "classic", x: 1 }]) expect((await put(b)).status, JSON.stringify(b)).toBe(422);
  });
});

describe("where the default applies", () => {
  it("switching there and back changes only projects made after it", async () => {
    const before = await created();
    await put(EARLY);
    const during = await created();
    const w = await makeDevice("work");
    const byConsole = (await (await consoleCall(w, "POST", "/console/projects", body(), await consoleTurn(w))).json()) as P;
    await put({ default_mode: "classic" });
    const after = await created();
    expect([before.mode, during.mode, byConsole.mode, after.mode]).toEqual(["classic", "managed", "managed", "classic"]);
    expect(await Promise.all([before, during, byConsole, after].map((p) => modeOf(p.id)))).toEqual(["classic", "managed", "managed", "classic"]);
  });

  it("an explicit mode wins, a workspace stays classic, and a replayed key returns the stored project unchanged", async () => {
    const b = body();
    const first = (await (await personCall("POST", "/projects", b)).json()) as P;
    await put(EARLY);
    const again = await personCall("POST", "/projects", b);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id: first.id, mode: "classic" });
    expect((await created({ mode: "classic" })).mode).toBe("classic");
    const workspace = await personCall("POST", "/projects", body({ kind: "workspace", repos: [] }));
    expect(workspace.status).toBe(201);
    expect(((await workspace.json()) as P).mode).toBe("classic");
    await put({ default_mode: "classic" });
    expect((await created({ mode: "managed" })).mode).toBe("managed");
  });

  it("the hub-improver's project stays classic", async () => {
    await put(EARLY);
    const at = Date.parse("2026-12-01T10:00:00.000Z");
    await env.DB.batch([
      env.DB.prepare("UPDATE improvement_agents SET enabled = 0, next_run_at = NULL, selftest_state = NULL"),
      env.DB.prepare("UPDATE improvement_agents SET enabled = 1, next_run_at = ? WHERE key = 'hub-improver'").bind(new Date(at).toISOString()),
    ]);
    await auditorsLoop(env.DB, at);
    const hub = await makeDevice("hub");
    const { id } = (await (await deviceCall(hub, "POST", "/queue/claim", { stage: "audit" })).json()) as { id: string };
    const r = await deviceCall(hub, "POST", `/queue/${id}/project`, { title: "T", proposal: "p", repos: ["milosanokklis-debug/ops-hub"], idempotency_key: `hub-improver:${id}` });
    expect(r.status).toBe(201);
    expect(((await r.json()) as P).mode).toBe("classic");
    expect(await countRows("projects", "mode = 'managed'")).toBe(0);
  });
});
