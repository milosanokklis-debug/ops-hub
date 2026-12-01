import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { expireLeases } from "../src/lease";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

// hub-parallel-builds: approved claims no longer hold one build per repo and path; they skip only a job whose branch
// another running job on the same repo uses. The per-repo cap is opsctl's.

interface Job { id: string; repo: string; path: string; state: string; attempts: number }

let seq = 0;
const uniq = () => `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
function body(over: Record<string, unknown> = {}) {
  const n = uniq();
  return { lane: "work", repo: "owner/parallel", path: `src/${n}`, title: "Build it", prompt: "Add the feature", idempotency_key: `par-${n}`, flow: "v3", ...over };
}

async function drain() {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
}

const post = (d: TestDevice, id: string, op: string, b?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, b);
const claim = (d: TestDevice, stage?: string) => deviceCall(d, "POST", "/queue/claim", stage === undefined ? undefined : { stage });
const QUALIFY = { handoff: "# Handoff\n\nDo the thing.", brief: "Adds the thing.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small change in one module." };
const row = (id: string) =>
  env.DB.prepare("SELECT state, lease_expires_at, claimed_by, attempts, branch FROM jobs WHERE id = ?").bind(id)
    .first<{ state: string; lease_expires_at: string | null; claimed_by: string | null; attempts: number; branch: string | null }>();
const pastLease = (id: string) => env.DB.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), id).run();
const setBranch = (id: string, branch: string) => env.DB.prepare("UPDATE jobs SET branch = ? WHERE id = ?").bind(branch, id).run();

/** A v3 job qualified (by a throwaway device) and approved, not claimed. */
async function approved(over: Record<string, unknown> = {}): Promise<Job> {
  const r = await personCall("POST", "/jobs", body(over));
  expect(r.status).toBe(201);
  const j = (await r.json()) as Job;
  expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
  const q = await makeDevice("work");
  const held = await claim(q, "qualifying");
  expect(held.status).toBe(200);
  expect(((await held.json()) as Job).id).toBe(j.id);
  expect((await post(q, j.id, "qualify", QUALIFY)).status).toBe(200);
  expect((await personCall("POST", `/jobs/${j.id}/approve`, {})).status).toBe(200);
  return j;
}

/** An approved job claimed into building by d; the claim must hand out exactly this job. */
async function building(d: TestDevice, over: Record<string, unknown> = {}): Promise<Job> {
  const j = await approved(over);
  const r = await claim(d, "approved");
  expect(r.status).toBe(200);
  const got = (await r.json()) as Job;
  expect([got.id, got.state]).toEqual([j.id, "building"]);
  return got;
}

beforeEach(drain);

describe("parallel builds on one repo", () => {
  it("AC-1.1 two approved jobs on the same repo and path can both be claimed into building", async () => {
    const d = await makeDevice("work");
    const path = `src/same-${uniq()}`;
    const a = await building(d, { path });
    const b = await approved({ path });
    const r = await claim(d, "approved");
    expect(r.status).toBe(200);
    const got = (await r.json()) as Job;
    expect([got.id, got.state, got.repo, got.path]).toEqual([b.id, "building", a.repo, a.path]);
    expect((await row(a.id))?.state).toBe("building");
  });

  it("AC-1.2 an approved job whose branch a running job on the same repo uses is skipped", async () => {
    const d = await makeDevice("work");
    const a = await building(d);
    expect((await post(d, a.id, "progress", { text: "started", branch: "ops/shared" })).status).toBe(200);
    expect((await row(a.id))?.branch).toBe("ops/shared");

    // Another path on the same repo, same branch (a retried job keeps its branch): refused.
    const c = await approved();
    await setBranch(c.id, "ops/shared");
    expect((await claim(d, "approved")).status).toBe(204);
    expect((await row(c.id))?.state).toBe("approved");

    // The skip is per job: a younger job on another branch is claimed past it.
    const e = await approved();
    await setBranch(e.id, "ops/other");
    const r = await claim(d, "approved");
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).id).toBe(e.id);
    expect((await row(c.id))?.state).toBe("approved");

    // The same branch name on another repo is no conflict.
    const f = await approved({ repo: "owner/elsewhere" });
    await setBranch(f.id, "ops/shared");
    const rf = await claim(d, "approved");
    expect(rf.status).toBe(200);
    expect(((await rf.json()) as Job).id).toBe(f.id);

    // Once the holder of the branch is done, the job on that branch is claimable.
    expect((await post(d, a.id, "complete", { result: "done" })).status).toBe(200);
    const rc = await claim(d, "approved");
    expect(rc.status).toBe(200);
    expect(((await rc.json()) as Job).id).toBe(c.id);
  });

  it("AC-1.3 lease expiry of one building job leaves the other on the same repo untouched", async () => {
    const d = await makeDevice("work");
    const path = `src/lease-${uniq()}`;
    const a = await building(d, { path });
    const b = await building(d, { path });
    const before = await row(b.id);
    await pastLease(a.id);
    await expireLeases(env.DB, Date.now());
    expect(await row(a.id)).toMatchObject({ state: "approved", lease_expires_at: null, claimed_by: null, attempts: 1 });
    expect(await row(b.id)).toEqual(before);

    // The expired job is claimed again while the other still builds.
    const again = await claim(d, "approved");
    expect(again.status).toBe(200);
    expect(((await again.json()) as Job).id).toBe(a.id);
    expect((await post(d, b.id, "renew")).status).toBe(200);
    expect((await post(d, b.id, "complete", { result: "done" })).status).toBe(200);
    expect((await row(b.id))?.state).toBe("done");
    expect((await row(a.id))?.state).toBe("building");
  });

  it("AC-1.5 a failed retry and a dead job leave the other building job on the same repo untouched", async () => {
    const d = await makeDevice("work");
    const path = `src/retry-${uniq()}`;
    const a = await building(d, { path });
    const b = await building(d, { path });
    const before = await row(b.id);
    expect((await post(d, a.id, "complete", { result: "failed", note: "tests red" })).status).toBe(200);
    expect(await row(a.id)).toMatchObject({ state: "approved", claimed_by: null, attempts: 1 });
    expect(await row(b.id)).toEqual(before);

    await env.DB.prepare("UPDATE jobs SET attempts = 2 WHERE id = ?").bind(a.id).run();
    const again = await claim(d, "approved");
    expect(again.status).toBe(200);
    expect(((await again.json()) as Job).id).toBe(a.id);
    expect((await post(d, a.id, "complete", { result: "failed", note: "still red" })).status).toBe(200);
    expect((await row(a.id))?.state).toBe("dead");
    expect(await row(b.id)).toEqual(before);
  });

  it("AC-1.4 a building job still blocks a v1 ready claim on the same repo and path", async () => {
    const d = await makeDevice("work");
    const path = `src/v1-${uniq()}`;
    await building(d, { path });
    expect((await personCall("POST", "/jobs", body({ path, flow: "v1" }))).status).toBe(201);
    expect((await claim(d)).status).toBe(204);
  });
});
