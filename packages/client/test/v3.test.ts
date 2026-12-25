import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient, verifySignature, canonicalString } from "../src/index.js";

interface Seen { method: string; url: string; headers: Headers; body: string }

function fakeFetch() {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: await req.text() });
    return Response.json({ ok: 1 });
  }) as typeof fetch;
  return { f, seen };
}

const BASE = "https://hub.example";
const line = (s: Seen) => `${s.method} ${new URL(s.url).pathname}${new URL(s.url).search}`;
const bodyOf = (s: Seen) => (s.body ? JSON.parse(s.body) : undefined);
const JOB = { lane: "work" as const, repo: "o/r", path: ".", title: "T", prompt: "P", idempotency_key: "k1" };
const QUAL = { handoff: "# H", brief: "B", agent: "builder", tier: "opus" as const, reasoning: "R" };

describe("contract v3 calls", () => {
  it("AC-6.1 device client sends every v3 device call signed, with the contract path and body", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const c = deviceClient({ baseUrl: BASE, deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await c.claim();
    await c.claim({ stage: "qualifying" });
    await c.claim({ stage: "approved" });
    await c.createJob({ ...JOB, flow: "v3" });
    await c.submitJob("j 1");
    await c.ask("j1", "Which db?", "steven");
    await c.ask("j1", "Old style?");
    await c.qualify("j1", QUAL);
    await c.progress("j1", { text: "step", step: 1, of: 2, session_ref: "s", branch: "b", pr_url: "https://x/pull/1", issue_url: "https://x/issues/1" });
    await c.setFlag("j1", { kind: "stalled", reason: "quiet" });
    await c.clearFlag("j1", "stalled");
    await c.answerQuestion("q 1", "use 0.4.0");
    await c.approveJob("j1");
    await c.rejectJob("j1", "no");
    await c.listJobs({ flag: "question", state: "building" });
    await c.listJobs();
    expect(seen.map(line)).toEqual([
      "POST /d/v1/queue/claim", "POST /d/v1/queue/claim", "POST /d/v1/queue/claim", "POST /d/v1/jobs", "POST /d/v1/jobs/j%201/submit",
      "POST /d/v1/queue/j1/ask", "POST /d/v1/queue/j1/ask", "POST /d/v1/queue/j1/qualify", "POST /d/v1/queue/j1/progress",
      "POST /d/v1/jobs/j1/flags", "POST /d/v1/jobs/j1/flags/stalled/clear", "POST /d/v1/questions/q%201/answer",
      "POST /d/v1/jobs/j1/approve", "POST /d/v1/jobs/j1/reject", "GET /d/v1/jobs?flag=question&state=building", "GET /d/v1/jobs",
    ]);
    expect(seen.map(bodyOf)).toEqual([
      undefined, { stage: "qualifying" }, { stage: "approved" }, { ...JOB, flow: "v3" }, undefined,
      { text: "Which db?", audience: "steven" }, { text: "Old style?" }, QUAL,
      { text: "step", step: 1, of: 2, session_ref: "s", branch: "b", pr_url: "https://x/pull/1", issue_url: "https://x/issues/1" },
      { kind: "stalled", reason: "quiet" }, undefined, { answer: "use 0.4.0" }, {}, { note: "no" }, undefined, undefined,
    ]);
    for (const s of seen) {
      const u = new URL(s.url);
      const msg = await canonicalString(s.method, u.pathname + u.search, s.headers.get("x-timestamp")!, s.body);
      const ok = await verifySignature(keys.publicKey, s.headers.get("x-signature")!, msg);
      expect(ok, line(s)).toBe(true);
    }
  });

  it("AC-6.2 person client sends the v3 person calls with the contract path and body", async () => {
    const { f, seen } = fakeFetch();
    const p = personClient({ baseUrl: BASE, fetch: f });
    await p.createJob({ ...JOB, flow: "v3" });
    await p.submitJob("j1");
    await p.approveJob("j1");
    await p.approveJob("j1", "Go.");
    await p.rejectJob("j1", "Use the client.");
    await p.setFlag("j1", { kind: "devops", reason: "stuck" });
    await p.clearFlag("j1", "helpmee");
    await p.listJobs({ flag: "helpmee" });
    await p.listJobSummaries({ state: "review" });
    await p.listJobsPage({ limit: 2, cursor: "abc", fields: "summary" });
    expect(seen.map(line)).toEqual([
      "POST /v1/jobs", "POST /v1/jobs/j1/submit", "POST /v1/jobs/j1/approve", "POST /v1/jobs/j1/approve", "POST /v1/jobs/j1/reject",
      "POST /v1/jobs/j1/flags", "POST /v1/jobs/j1/flags/helpmee/clear", "GET /v1/jobs?flag=helpmee",
      "GET /v1/jobs?state=review&fields=summary", "GET /v1/jobs?limit=2&cursor=abc&fields=summary",
    ]);
    expect(seen.map(bodyOf)).toEqual([
      { ...JOB, flow: "v3" }, undefined, {}, { note: "Go." }, { note: "Use the client." }, { kind: "devops", reason: "stuck" }, undefined, undefined, undefined, undefined,
    ]);
  });

  it("getJob sends GET /jobs/<id>", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const c = deviceClient({ baseUrl: BASE, deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await c.getJob("j 1");
    expect(seen.map(line)).toEqual(["GET /d/v1/jobs/j%201"]);
  });

  it("v3.63 getJob returns handoff_at; the client is 0.53.0", async () => {
    const keys = await generateDeviceKeys();
    const at = "2026-12-12T10:00:00.000Z";
    const f = (async () => Response.json({ id: "j1", handoff: "# H", handoff_at: at })) as typeof fetch;
    const c = deviceClient({ baseUrl: BASE, deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    const job = await c.getJob("j1");
    const got: string | null | undefined = job.handoff_at;
    expect(got).toBe(at);
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(pkg.version).toBe("0.53.0");
  });

  it("v3.83 claim sends an optional agent", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const c = deviceClient({ baseUrl: BASE, deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await c.claim({ stage: "approved", agent: "local-builder" });
    expect(seen.map(line)).toEqual(["POST /d/v1/queue/claim"]);
    expect(bodyOf(seen[0])).toEqual({ stage: "approved", agent: "local-builder" });
  });

  it("v3.86 claim sends optional exclude_repos", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const c = deviceClient({ baseUrl: BASE, deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await c.claim({ stage: "approved", exclude_repos: ["o/full"] });
    expect(bodyOf(seen[0])).toEqual({ stage: "approved", exclude_repos: ["o/full"] });
  });
});
