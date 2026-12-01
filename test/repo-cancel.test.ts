import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, call, BASE } from "./helpers";
import type { JobState } from "../packages/client/src/types";

interface Job { id: string; repo: string; state: string; note: string | null; lease_expires_at: string | null }

let seq = 0;
const body = (over: Record<string, unknown> = {}) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/name", path: `p/${n}`, title: "T", prompt: "P", idempotency_key: `rc-${n}`, flow: "v1", ...over };
};
const create = (over: Record<string, unknown> = {}) => personCall("POST", "/jobs", body(over));
const types = async (id: string) =>
  (await env.DB.prepare("SELECT type FROM events WHERE subject_id = ? ORDER BY id").bind(id).all<{ type: string }>()).results.map((r) => r.type);

describe("job repo format", () => {
  it("AC-1.1 a bare repo name is rejected and the message says owner/name", async () => {
    const r = await create({ repo: "personal-planner" });
    expect(r.status).toBe(422);
    const text = JSON.stringify(await r.json());
    expect(text).toContain("bad_body");
    expect(text).toContain("owner/name");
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
    "owner/name.git",
    "https://github.com/owner/.git",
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
  it("AC-2.1 cancel moves a non-terminal job to cancelled with a cancelled note and one event", async () => {
    const j = (await (await create({ flow: "v3" })).json()) as Job;
    const r = await personCall("POST", `/jobs/${j.id}/cancel`, { note: "retired v1 job" });
    expect(r.status).toBe(200);
    const out = (await r.json()) as Job;
    expect(out.state).toBe("cancelled");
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
    expect(((await r.json()) as Job).state).toBe("cancelled");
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
    expect(((await r.json()) as Job).state).toBe("cancelled");
  });

  it("AC-2.1 cancel clears the holder and lease of a claimed job", async () => {
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE state NOT IN ('done', 'dead', 'failed')").run();
    const d = await makeDevice("work");
    const j = (await (await create()).json()) as Job;
    const claimed = await deviceCall(d, "POST", "/queue/claim");
    expect(((await claimed.json()) as Job).id).toBe(j.id);
    const before = await env.DB.prepare("SELECT lease_expires_at, claimed_by FROM jobs WHERE id = ?").bind(j.id).first<{ lease_expires_at: string | null; claimed_by: string | null }>();
    expect(before!.lease_expires_at).not.toBeNull();
    expect((await personCall("POST", `/jobs/${j.id}/cancel`)).status).toBe(200);
    const after = await env.DB.prepare("SELECT lease_expires_at, claimed_by, state FROM jobs WHERE id = ?").bind(j.id).first<{ lease_expires_at: string | null; claimed_by: string | null; state: string }>();
    expect(after).toEqual({ lease_expires_at: null, claimed_by: null, state: "failed" });
  });

  it.each(["v1", "v3"])("AC-2.1 cancel closes the open questions of a %s job", async (flow) => {
    const j = (await (await create(flow === "v3" ? { flow: "v3" } : {})).json()) as Job;
    await env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?, ?, 'q?', ?, 'owner')")
      .bind(`q-${crypto.randomUUID()}`, j.id, new Date().toISOString()).run();
    expect((await personCall("POST", `/jobs/${j.id}/cancel`)).status).toBe(200);
    const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM questions WHERE job_id = ? AND answer IS NULL").bind(j.id).first<{ n: number }>();
    expect(open!.n).toBe(0);
  });

  it.each(["done", "failed", "dead"])("AC-2.2 cancelling a %s job changes no state, note or event", async (state) => {
    const j = (await (await create()).json()) as Job;
    await env.DB.prepare("UPDATE jobs SET state = ?, note = 'orig' WHERE id = ?").bind(state, j.id).run();
    const evs = await types(j.id);
    const r = await personCall("POST", `/jobs/${j.id}/cancel`, { note: "x" });
    expect(r.status).toBe(200);
    const out = (await r.json()) as Job;
    expect(out.state).toBe(state);
    expect(out.note).toBe("orig");
    expect(await types(j.id)).toEqual(evs);
  });
});

describe("cancelled state on read (v3.24)", () => {
  const stored = async (note: string) => {
    const j = (await (await create({ flow: "v3" })).json()) as Job;
    await env.DB.prepare("UPDATE jobs SET state = 'failed', note = ? WHERE id = ?").bind(note, j.id).run();
    return j.id;
  };
  const list = async (query: string) => {
    const r = await personCall("GET", `/jobs${query}`);
    expect(r.status).toBe(200);
    return (await r.json()) as Job[];
  };
  const stateIn = (jobs: Job[], id: string) => jobs.find((x) => x.id === id)?.state;

  it("a cancelled job reads as cancelled everywhere, and its event says so", async () => {
    const j = (await (await create({ flow: "v3" })).json()) as Job;
    const r = await personCall("POST", `/jobs/${j.id}/cancel`, { note: "obsolete" });
    expect(((await r.json()) as Job).state).toBe("cancelled");
    expect(((await (await personCall("GET", `/jobs/${j.id}`)).json()) as Job).state).toBe("cancelled");
    expect(stateIn(await list(""), j.id)).toBe("cancelled");
    expect(stateIn(await list("?fields=summary"), j.id)).toBe("cancelled");
    const ev = await env.DB.prepare("SELECT data FROM events WHERE subject_id = ? AND type = 'job.cancelled'").bind(j.id).first<{ data: string }>();
    expect(JSON.parse(ev!.data).state).toBe("cancelled");
    const raw = await env.DB.prepare("SELECT state FROM jobs WHERE id = ?").bind(j.id).first<{ state: string }>();
    expect(raw!.state).toBe("failed");
  });

  it("an old cancel reads as cancelled, a real failure stays failed, and the filter tells them apart", async () => {
    const old = await stored("cancelled: old");
    const boom = await stored("boom");
    const all = await list("");
    expect(stateIn(all, old)).toBe("cancelled");
    expect(stateIn(all, boom)).toBe("failed");
    const want: JobState = "cancelled";
    const cancelled = await list(`?state=${want}`);
    expect(cancelled.map((x) => x.id)).toContain(old);
    expect(cancelled.every((x) => x.state === "cancelled")).toBe(true);
    const failed = await list("?state=failed");
    expect(failed.map((x) => x.id)).toContain(boom);
    expect(failed.map((x) => x.id)).not.toContain(old);
    expect(failed.every((x) => x.state === "failed")).toBe(true);
    expect((await personCall("GET", "/jobs?state=nope")).status).toBe(422);
  });

  it("open=1 still leaves cancelled jobs out, and a second cancel is a no-op", async () => {
    const old = await stored("cancelled");
    expect((await list("?open=1")).map((x) => x.id)).not.toContain(old);
    const evs = await types(old);
    const r = await personCall("POST", `/jobs/${old}/cancel`, { note: "again" });
    const out = (await r.json()) as Job;
    expect([out.state, out.note]).toEqual(["cancelled", "cancelled"]);
    expect(await types(old)).toEqual(evs);
  });
});
