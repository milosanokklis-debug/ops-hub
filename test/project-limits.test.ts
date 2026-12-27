import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import contract from "../docs/contract.md?raw";
import { LIMIT_DEFAULTS } from "../src/limits";
import { accessToken, call, countRows, deviceCall, makeDevice, personCall, personReq, type TestDevice } from "./helpers";
import { newProject, sec, type Project } from "./project-helpers";

interface Limits { rules: Record<string, string>; notes: string[] }
type Limited = Project & { limits: (Limits & { version: number }) | null; limits_draft: Limits | null };
let work: TestDevice;
beforeAll(async () => {
  work = await makeDevice("work");
});

const DRAFT = { rules: { new_job: "ask" }, notes: ["Ask before a new vendor"] };
const managed = async () => (await newProject({ mode: "managed", goal: "Ship it" })) as Limited;
const read = async (r: Response) => (await r.json()) as Limited;
const get = async (id: string) => read(await personCall("GET", `/projects/${id}`));
const patch = (id: string, b: unknown, token?: string) => personCall("PATCH", `/projects/${id}`, b, token);
const devicePatch = (id: string, b: unknown) => deviceCall(work, "PATCH", `/projects/${id}`, b);
const setState = (id: string, state = "active", token?: string) => personCall("POST", `/projects/${id}/state`, { state }, token);
const plan = async (id: string) => expect((await personCall("PUT", `/projects/${id}/sections`, { sections: [sec("a")] })).status).toBe(200);
const refusal = async (r: Response) => ({ status: r.status, ...((await r.json()) as { error: string; detail: string }) });
const service = (name: string) => accessToken({ sub: "", common_name: name });

describe("project limits: stored and returned (v3.108)", () => {
  it("a project without limits reads null for both fields", async () => {
    const p = (await newProject()) as Limited;
    expect([p.limits, p.limits_draft]).toEqual([null, null]);
    const again = await read(await deviceCall(work, "GET", `/projects/${p.id}`));
    expect([again.limits, again.limits_draft]).toEqual([null, null]);
  });

  it("a device's list while planning is a draft and leaves the limits alone", async () => {
    const p = await managed();
    const r = await devicePatch(p.id, { limits: DRAFT });
    expect(r.status).toBe(200);
    expect(await read(r)).toMatchObject({ limits: null, limits_draft: DRAFT });
    expect((await read(await devicePatch(p.id, { limits: { notes: ["  Only this  "] } }))).limits_draft).toEqual({ rules: {}, notes: ["Only this"] });
    expect((await get(p.id)).changes.filter((c) => c.text.includes("limits draft"))).toHaveLength(2);
  });

  it("refuses an unknown key, a bad value and bad notes with 422", async () => {
    const p = await managed();
    const bad: unknown[] = [
      null, [], "x", {}, { other: 1 }, { rules: null }, { rules: [] }, { rules: { fly: "ask" } }, { rules: { toString: "ask" } }, { rules: { money: "maybe" } }, { rules: { money: null } },
      { notes: null }, { notes: "x" }, { notes: Array(11).fill("n") }, { notes: ["x".repeat(201)] }, { notes: ["  "] }, { notes: [1] },
    ];
    for (const limits of bad) {
      expect((await devicePatch(p.id, { limits })).status, JSON.stringify(limits)).toBe(422);
      expect((await patch(p.id, { limits })).status, JSON.stringify(limits)).toBe(422);
    }
    expect(await get(p.id)).toMatchObject({ limits: null, limits_draft: null });
    expect((await patch(p.id, { limits: { notes: Array(10).fill("x".repeat(200)) } })).status).toBe(200);
  });

  it("the owner's list becomes the limits in any state, one version up, and clears the draft", async () => {
    const p = await managed();
    await devicePatch(p.id, { limits: DRAFT });
    expect(await read(await patch(p.id, { limits: { rules: { money: "allow" } } }))).toMatchObject({ limits: { version: 1, rules: { money: "allow" }, notes: [] }, limits_draft: null });
    await plan(p.id);
    expect((await setState(p.id)).status).toBe(200);
    const two = await read(await patch(p.id, { limits: DRAFT }));
    expect(two.limits).toEqual({ version: 2, ...DRAFT });
    expect(two.changes.filter((c) => /^limits version \d set/.test(c.text)).map((c) => c.text.slice(0, 16))).toEqual(["limits version 1", "limits version 2"]);
  });

  it("a device changes nothing on an active project", async () => {
    const p = await managed();
    await patch(p.id, { limits: DRAFT });
    await plan(p.id);
    await setState(p.id);
    const before = await countRows("project_changes", "project_id = ?", p.id);
    expect(await refusal(await devicePatch(p.id, { limits: { rules: { money: "allow" } } }))).toMatchObject({ status: 403, error: "forbidden" });
    expect(await get(p.id)).toMatchObject({ limits: { version: 1, ...DRAFT }, limits_draft: null });
    expect(await countRows("project_changes", "project_id = ?", p.id)).toBe(before);
  });

  it("a classic project is 409 for the owner and a device, also when the same request makes it classic", async () => {
    const p = await newProject();
    for (const r of [await patch(p.id, { limits: DRAFT }), await devicePatch(p.id, { limits: DRAFT })]) expect(await refusal(r)).toMatchObject({ status: 409, error: "bad_state" });
    const m = await managed();
    expect((await patch(m.id, { limits: DRAFT, mode: "classic" })).status).toBe(409);
    expect(await get(m.id)).toMatchObject({ mode: "managed", limits: null });
    expect(await read(await patch(p.id, { limits: DRAFT, mode: "managed" }))).toMatchObject({ mode: "managed", limits: { version: 1 } });
  });

  it("two owner writes at once never share a version", async () => {
    const p = await managed();
    const rs = await Promise.all(["ask", "allow"].map((v) => patch(p.id, { limits: { rules: { doc: v } } })));
    const ok = rs.filter((r) => r.status === 200).length;
    expect(rs.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect((await get(p.id)).limits!.version).toBe(ok);
  });
});

describe("who the owner is (v3.108)", () => {
  const saved = env.OWNER_SITE_CLIENT_IDS;
  beforeEach(() => {
    env.OWNER_SITE_CLIENT_IDS = "site.access";
  });
  afterEach(() => {
    env.OWNER_SITE_CLIENT_IDS = saved;
  });

  it("another service token or another person is 403 and changes nothing", async () => {
    const p = await managed();
    for (const token of [await service("other.access"), await accessToken({ email: "someone@example.edu" })]) {
      expect(await refusal(await patch(p.id, { limits: DRAFT }, token))).toMatchObject({ status: 403, error: "forbidden" });
    }
    expect(await get(p.id)).toMatchObject({ limits: null, limits_draft: null });
  });

  it("the owner's site sets them, with or without a forwarded owner token", async () => {
    const p = await managed();
    expect((await patch(p.id, { limits: DRAFT }, await service("site.access"))).status).toBe(200);
    const req = await personReq("PATCH", `/projects/${p.id}`, { limits: DRAFT }, await service("site.access"));
    req.headers.set("X-Owner-Access-Jwt", "unverifiable");
    expect((await call(req)).status).toBe(200);
    expect((await get(p.id)).limits!.version).toBe(2);
  });
});

describe("starting the project approves the draft (v3.108)", () => {
  const drafted = async () => {
    const p = await managed();
    await plan(p.id);
    await devicePatch(p.id, { limits: DRAFT });
    return p;
  };
  const deviceStart = (id: string) => deviceCall(work, "POST", `/projects/${id}/state`, { state: "active" });
  /** Another writer gets in between the request's read and its write. */
  const startWhile = async (id: string, sql: string) => {
    const batch = env.DB.batch.bind(env.DB);
    const spy = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (stmts) => {
      await env.DB.prepare(sql).bind(id).run();
      return batch(stmts);
    });
    try {
      return await refusal(await setState(id));
    } finally {
      spy.mockRestore();
    }
  };

  it("the owner's start makes the draft version 1 and clears it", async () => {
    const p = await drafted();
    const r = await read(await setState(p.id));
    expect(r).toMatchObject({ state: "active", limits: { version: 1, ...DRAFT }, limits_draft: null });
    expect(r.changes.map((c) => c.text)).toContain("state planning -> active");
    expect(r.changes.filter((c) => c.text.startsWith("limits version 1 set"))).toHaveLength(1);
  });

  it("a device or another service token does not start a project with a draft", async () => {
    const p = await drafted();
    for (const r of [await deviceStart(p.id), await setState(p.id, "active", await service("other.access"))]) {
      const no = await refusal(r);
      expect(no).toMatchObject({ status: 403, error: "forbidden" });
      expect(no.detail).toContain("limits");
    }
    expect(await get(p.id)).toMatchObject({ state: "planning", limits: null, limits_draft: DRAFT });
  });

  it("a draft still waits for the owner when the project was paused before its first start", async () => {
    const p = await drafted();
    await setState(p.id, "paused", await service("other.access"));
    expect((await deviceStart(p.id)).status).toBe(403);
    expect((await setState(p.id, "active", await service("other.access"))).status).toBe(403);
    expect(await get(p.id)).toMatchObject({ state: "paused", limits: null, limits_draft: DRAFT });
    expect(await read(await setState(p.id))).toMatchObject({ state: "active", limits: { version: 1, ...DRAFT }, limits_draft: null });
  });

  it("a draft that changed or appeared after the read is 409, never approved unseen", async () => {
    const p = await drafted();
    const changed = await startWhile(p.id, `UPDATE projects SET limits_draft = '{"rules":{"money":"allow"},"notes":[]}' WHERE id = ?`);
    expect(changed).toMatchObject({ status: 409, error: "bad_state" });
    expect(changed.detail).toContain("limits draft");
    expect(await get(p.id)).toMatchObject({ state: "planning", limits: null, limits_draft: { rules: { money: "allow" } } });
    const q = await managed();
    await plan(q.id);
    expect((await startWhile(q.id, `UPDATE projects SET limits_draft = '{"rules":{},"notes":["n"]}' WHERE id = ?`)).status).toBe(409);
    expect((await get(q.id)).state).toBe("planning");
  });

  it("a start refused because the state changed says so", async () => {
    const p = await drafted();
    const no = await startWhile(p.id, "UPDATE projects SET state = 'archived' WHERE id = ?");
    expect(no).toMatchObject({ status: 409, error: "bad_state" });
    expect(no.detail).toContain("the project is no longer planning");
  });

  it("without a draft a device starts it; pause and resume leave the limits alone", async () => {
    const p = await managed();
    await plan(p.id);
    expect((await deviceStart(p.id)).status).toBe(200);
    expect(await get(p.id)).toMatchObject({ state: "active", limits: null });
    const q = await drafted();
    await setState(q.id);
    await setState(q.id, "paused");
    expect((await deviceStart(q.id)).status).toBe(200);
    expect((await get(q.id)).limits!.version).toBe(1);
  });

  it("a project made classic again starts for a device and approves nothing", async () => {
    const p = await drafted();
    await patch(p.id, { mode: "classic" });
    expect((await deviceStart(p.id)).status).toBe(200);
    expect((await get(p.id)).limits).toBeNull();
  });
});

describe("the contract (v3.108)", () => {
  it("documents both fields and every key with its default", () => {
    const section = contract.split("\n## ").find((s) => s.startsWith("Contract v3.108:"))!;
    expect(section).toContain("`limits_draft`");
    expect(section).toContain("`limits`");
    for (const [value, row] of [["ask", section.match(/^\| `ask` \|.*$/m)![0]], ["allow", section.match(/^\| `allow` \|.*$/m)![0]]]) {
      const keys = Object.entries(LIMIT_DEFAULTS).filter(([, v]) => v === value).map(([k]) => k);
      expect([...row.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).slice(1)).toEqual(keys);
    }
  });
});
