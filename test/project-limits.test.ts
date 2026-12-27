import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
      { notes: "x" }, { notes: Array(11).fill("n") }, { notes: ["x".repeat(201)] }, { notes: ["  "] }, { notes: [1] },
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
