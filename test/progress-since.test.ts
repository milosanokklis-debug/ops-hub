import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, type TestDevice } from "./helpers";

interface Entry { id: string; seq?: number; text: string; at: string }
interface Job { id: string; progress: Entry[]; progress_cursor?: number }

let n = 0;
const body = () => ({ lane: "personal", repo: "owner/since", path: `src/s${++n}`, title: "Since", prompt: "Add", idempotency_key: `ps-${crypto.randomUUID()}`, flow: "v3" });
const mk = async (d: TestDevice) => (await (await deviceCall(d, "POST", "/jobs", body())).json()) as Job;
const AT = "2026-12-03T10:00:00.000Z";
const addRow = (jobId: string, text: string, at = AT) =>
  env.DB.prepare("INSERT INTO job_progress (id, job_id, at, actor, text) VALUES (?, ?, ?, 'test', ?)").bind(crypto.randomUUID(), jobId, at, text).run();
const getJob = async (d: TestDevice, path: string) => (await (await deviceCall(d, "GET", path)).json()) as Job;

describe("v3.32 progress_since", () => {
  it("AC-1 equal timestamps: since=0 returns all with increasing seq, then exactly the new row; other jobs never leak", async () => {
    const d = await makeDevice("personal");
    const a = await mk(d);
    const b = await mk(d);
    for (const t of ["a1", "a2", "a3"]) await addRow(a.id, t);
    await addRow(b.id, "b1");
    const full = await getJob(d, `/jobs/${a.id}?progress_since=0`);
    expect(full.progress.map((e) => e.text)).toEqual(["a1", "a2", "a3"]);
    const seqs = full.progress.map((e) => e.seq!);
    expect(seqs.every((s, i) => Number.isInteger(s) && (i === 0 || s > seqs[i - 1]))).toBe(true);
    // b1 was posted after a3, so the hub-wide cursor is past a3's seq.
    expect(full.progress_cursor).toBeGreaterThan(seqs[2]);
    const cursor = full.progress_cursor!;
    await addRow(a.id, "a4");
    const delta = await getJob(d, `/jobs/${a.id}?progress_since=${cursor}`);
    expect(delta.progress.map((e) => e.text)).toEqual(["a4"]);
    expect(delta.progress_cursor).toBe(delta.progress[0].seq);
    const again = await getJob(d, `/jobs/${a.id}?progress_since=${delta.progress_cursor}`);
    expect(again.progress).toEqual([]);
    expect(again.progress_cursor).toBe(delta.progress_cursor);
    const list = (await (await deviceCall(d, "GET", `/jobs?open=1&progress_since=${cursor}`)).json()) as Job[];
    expect(list.find((j) => j.id === a.id)!.progress.map((e) => e.text)).toEqual(["a4"]);
    expect(list.find((j) => j.id === b.id)!.progress).toEqual([]);
    expect(list.find((j) => j.id === b.id)!.progress_cursor).toBe(delta.progress_cursor);
  });

  it("AC-1 the cursor is the last seq when the job holds the newest rows", async () => {
    const d = await makeDevice("personal");
    const a = await mk(d);
    for (const t of ["x1", "x2", "x3"]) await addRow(a.id, t);
    const full = await getJob(d, `/jobs/${a.id}?progress_since=0`);
    expect(full.progress).toHaveLength(3);
    expect(full.progress_cursor).toBe(full.progress[2].seq);
  });

  it("AC-1 no param: no seq and no progress_cursor, same keys as before", async () => {
    const d = await makeDevice("personal");
    const a = await mk(d);
    await addRow(a.id, "p1");
    const one = await getJob(d, `/jobs/${a.id}`);
    expect("progress_cursor" in one).toBe(false);
    expect(Object.keys(one.progress[0]).sort()).toEqual(["actor", "at", "id", "issue_url", "job_id", "of", "pr_url", "step", "text"]);
    const list = (await (await deviceCall(d, "GET", "/jobs?open=1")).json()) as Job[];
    expect(list.find((j) => j.id === a.id)).toEqual(one);
    const withSince = await getJob(d, `/jobs/${a.id}?progress_since=0`);
    const { progress_cursor: _c, progress: p, ...rest } = withSince;
    const { progress: p0, ...rest0 } = one;
    expect(rest).toEqual(rest0);
    expect(p.map(({ seq: _s, ...e }) => e)).toEqual(p0);
  });

  it("AC-1 summary accepts and ignores progress_since", async () => {
    const d = await makeDevice("personal");
    const r = await deviceCall(d, "GET", "/jobs?fields=summary&progress_since=0");
    expect(r.status).toBe(200);
    const rows = (await r.json()) as Record<string, unknown>[];
    expect(rows.every((x) => !("progress" in x) && !("progress_cursor" in x))).toBe(true);
  });

  it("AC-1 bad progress_since is 422 bad_body on both routes", async () => {
    const d = await makeDevice("personal");
    const a = await mk(d);
    for (const v of ["-1", "abc", "1.5", "1234567890123456", "", "1e3"]) {
      for (const path of [`/jobs?progress_since=${v}`, `/jobs/${a.id}?progress_since=${v}`]) {
        const r = await deviceCall(d, "GET", path);
        expect(r.status, path).toBe(422);
        expect(((await r.json()) as { error: string }).error).toBe("bad_body");
      }
    }
    expect((await deviceCall(d, "GET", `/jobs/${a.id}?progress_since=123456789012345`)).status).toBe(200);
  });
});
