import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, call, BASE } from "./helpers";

interface Job { id: string; repo: string; state: string; note: string | null; lease_expires_at: string | null }

let seq = 0;
const body = (over: Record<string, unknown> = {}) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/name", path: `p/${n}`, title: "T", prompt: "P", idempotency_key: `rc-${n}`, ...over };
};
const create = (over: Record<string, unknown> = {}) => personCall("POST", "/jobs", body(over));
const types = async (id: string) =>
  (await env.DB.prepare("SELECT type FROM events WHERE subject_id = ? ORDER BY id").bind(id).all<{ type: string }>()).results.map((r) => r.type);

describe("job repo format", () => {
  it("AC-1.1 a bare repo name is rejected and the message says owner/name", async () => {
    const r = await create({ repo: "personal-planner" });
    expect(r.status).toBe(422);
    expect(JSON.stringify(await r.json())).toContain("owner/name");
  });

  it("AC-1.2 owner/name is accepted and stored as sent", async () => {
    const r = await create({ repo: "milo-s/my.repo_1" });
    expect(r.status).toBe(201);
    expect(((await r.json()) as Job).repo).toBe("milo-s/my.repo_1");
  });

  it.each([
    ["https://github.com/owner/name", "owner/name"],
    ["https://github.com/owner/name.git", "owner/name"],
    ["https://github.com/owner/name/", "owner/name"],
    ["http://github.com/Owner/Na.me.git", "Owner/Na.me"],
  ])("AC-1.3 %s is stored as %s", async (url, want) => {
    const r = await create({ repo: url });
    expect(r.status).toBe(201);
    expect(((await r.json()) as Job).repo).toBe(want);
  });

  it.each([
    "https://gitlab.com/owner/name",
    "https://github.com/owner/name/tree/main",
    "https://github.com/owner",
    "owner/na me",
    "owner/name/extra",
    "/name",
    "owner/",
    "-bad/name",
    "owner/..",
  ])("AC-1.4 %s is rejected", async (repo) => {
    const r = await create({ repo });
    expect(r.status).toBe(422);
  });

  it("AC-1.2 a device creating a v3 job needs owner/name too", async () => {
    const d = await makeDevice("work");
    expect((await deviceCall(d, "POST", "/jobs", body({ flow: "v3", repo: "bare" }))).status).toBe(422);
    expect((await deviceCall(d, "POST", "/jobs", body({ flow: "v3" }))).status).toBe(201);
  });
});

describe("job cancel", () => {
  it("AC-2.1 cancel moves a non-terminal job to failed with a cancelled note and one event", async () => {
    const j = (await (await create({ flow: "v3" })).json()) as Job;
    const r = await personCall("POST", `/jobs/${j.id}/cancel`, { note: "retired v1 job" });
    expect(r.status).toBe(200);
    const out = (await r.json()) as Job;
    expect(out.state).toBe("failed");
    expect(out.note).toMatch(/^cancelled/);
    expect(out.note).toContain("retired v1 job");
    expect(out.lease_expires_at).toBeNull();
    expect((await types(j.id)).filter((t) => t === "job.cancelled")).toHaveLength(1);
  });

  it("AC-2.1 cancel works on a v1 job in ready, with no body", async () => {
    const j = (await (await create()).json()) as Job;
    expect(j.state).toBe("ready");
    const r = await personCall("POST", `/jobs/${j.id}/cancel`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).state).toBe("failed");
  });

  it("AC-2.2 cancelling twice leaves state, note and events unchanged", async () => {
    const j = (await (await create()).json()) as Job;
    const first = (await (await personCall("POST", `/jobs/${j.id}/cancel`, { note: "a" })).json()) as Job;
    const evs = await types(j.id);
    const r = await personCall("POST", `/jobs/${j.id}/cancel`, { note: "b" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).note).toBe(first.note);
    expect(await types(j.id)).toEqual(evs);
  });

  it("AC-2.2 cancelling a done job changes nothing", async () => {
    const j = (await (await create()).json()) as Job;
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(j.id).run();
    const r = await personCall("POST", `/jobs/${j.id}/cancel`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).state).toBe("done");
  });

  it("AC-2.3 no token is 401, unknown id is 404", async () => {
    const j = (await (await create()).json()) as Job;
    expect((await call(new Request(`${BASE}/v1/jobs/${j.id}/cancel`, { method: "POST" }))).status).toBe(401);
    expect((await personCall("POST", "/jobs/nope/cancel")).status).toBe(404);
  });

  it("AC-2.3 a device of the other lane gets 403 and the job is untouched", async () => {
    const j = (await (await create({ lane: "work" })).json()) as Job;
    const other = await makeDevice("personal");
    expect((await deviceCall(other, "POST", `/jobs/${j.id}/cancel`)).status).toBe(403);
    expect((await env.DB.prepare("SELECT state FROM jobs WHERE id = ?").bind(j.id).first<{ state: string }>())!.state).toBe("ready");
  });

  it("AC-2.4 a device of the job's lane can cancel it", async () => {
    const j = (await (await create({ lane: "work", flow: "v3" })).json()) as Job;
    const d = await makeDevice("work");
    const r = await deviceCall(d, "POST", `/jobs/${j.id}/cancel`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).state).toBe("failed");
  });
});
