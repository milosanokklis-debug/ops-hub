import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";

interface Seen { method: string; path: string; body: unknown; token: string | null; signed: boolean }

function fakeFetch(reply: () => Response = () => Response.json({})) {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const text = await req.text();
    seen.push({ method: req.method, path: u.pathname + u.search, body: text ? JSON.parse(text) : undefined, token: req.headers.get("X-Console-Token"), signed: !!req.headers.get("X-Signature") });
    return reply();
  }) as typeof fetch;
  return { f, seen };
}

describe("console calls (v3.16)", () => {
  it("AC-6.1 person calls use the contract paths and bodies", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: "https://hub.example", fetch: f });
    await c.getConsole("work");
    await c.consoleMessages("work", { after: 5, limit: 50 });
    await c.consoleMessages("personal", { before: 9 });
    await c.consoleMessages("personal");
    await c.postConsoleMessage("work", "status?");
    await c.stopConsole("work");
    await c.resetConsole("personal");
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "GET /v1/consoles/work", "GET /v1/consoles/work/messages?after=5&limit=50", "GET /v1/consoles/personal/messages?before=9",
      "GET /v1/consoles/personal/messages", "POST /v1/consoles/work/messages", "POST /v1/consoles/work/stop", "POST /v1/consoles/personal/reset",
    ]);
    expect(seen[4].body).toEqual({ text: "status?" });
    expect(seen[5].body).toEqual({});
    expect(seen[6].body).toEqual({});
  });

  it("AC-6.2 device calls are signed; consoleClaim is null on 204; consoleTurn sends the token on every call", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch(() => new Response(null, { status: 204 }));
    const d = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await d.consolePending();
    expect(await d.consoleClaim()).toBeNull();
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /d/v1/console/pending", "POST /d/v1/console/claim"]);
    expect(seen.every((s) => s.signed && s.token === null)).toBe(true);
    expect(seen[1].body).toEqual({});

    const t = fakeFetch();
    const dt = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: t.f });
    const turn = dt.consoleTurn("tok-1");
    await turn.append([{ kind: "text", body: { text: "hi" }, id: "m1" }]);
    await turn.setState({ session_id: "s1", status: "running Bash" });
    await turn.renew();
    await turn.finish({ outcome: "done", session_id: "s1" });
    await turn.listJobs({ state: "building" });
    await turn.getJob("j 1");
    await turn.createJob({ lane: "work", repo: "o/r", path: "p", title: "t", prompt: "x", idempotency_key: "k" });
    await turn.submitJob("j1");
    await turn.approveJob("j1", "ok");
    await turn.rejectJob("j1", "no");
    await turn.cancelJob("j1");
    await turn.setFlag("j1", { kind: "stalled", reason: "r" });
    await turn.clearFlag("j1", "helpmee");
    await turn.answerQuestion("j1", "q1", "yes");
    await turn.createProject({ lane: "work", title: "t", proposal: "p", repos: ["o/r"], idempotency_key: "k" });
    await turn.listProjects({ state: "planning" });
    expect(t.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "POST /d/v1/console/messages", "POST /d/v1/console/state", "POST /d/v1/console/renew", "POST /d/v1/console/finish",
      "GET /d/v1/console/jobs?state=building", "GET /d/v1/console/jobs/j%201", "POST /d/v1/console/jobs", "POST /d/v1/console/jobs/j1/submit",
      "POST /d/v1/console/jobs/j1/approve", "POST /d/v1/console/jobs/j1/reject", "POST /d/v1/console/jobs/j1/cancel", "POST /d/v1/console/jobs/j1/flags",
      "POST /d/v1/console/jobs/j1/flags/helpmee/clear", "POST /d/v1/console/jobs/j1/questions/q1/answer",
      "POST /d/v1/console/projects", "GET /d/v1/console/projects?state=planning",
    ]);
    expect(t.seen.every((s) => s.signed && s.token === "tok-1")).toBe(true);
    expect(t.seen[0].body).toEqual({ messages: [{ kind: "text", body: { text: "hi" }, id: "m1" }] });
    expect(t.seen[3].body).toEqual({ outcome: "done", session_id: "s1" });
    expect(t.seen[8].body).toEqual({ note: "ok" });
    expect(t.seen[13].body).toEqual({ answer: "yes" });
  });

  it("v3.22 archive calls: turn calls send the token; person calls use the lane path", async () => {
    const keys = await generateDeviceKeys();
    const t = fakeFetch();
    const turn = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: t.f }).consoleTurn("tok-2");
    await turn.archive({ session_id: "S1", reason: "idle", note: "n" });
    await turn.archives();
    await turn.archiveMessages("a 1", { limit: 20 });
    expect(t.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "POST /d/v1/console/archive", "GET /d/v1/console/archives", "GET /d/v1/console/archives/a%201/messages?limit=20",
    ]);
    expect(t.seen.every((s) => s.signed && s.token === "tok-2")).toBe(true);
    expect(t.seen[0].body).toEqual({ session_id: "S1", reason: "idle", note: "n" });
    const p = fakeFetch(() => Response.json([]));
    const c = personClient({ baseUrl: "https://hub.example", fetch: p.f });
    await c.consoleArchives("work");
    await c.consoleArchiveMessages("personal", "a1");
    expect(p.seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /v1/consoles/work/archives", "GET /v1/consoles/personal/archives/a1/messages"]);
  });

  it("AC-6.3 the client package is version 0.46.0", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(pkg.version).toBe("0.46.0");
  });
});

describe("v3.18 usage windows, runs and PR calls", () => {
  it("person calls use the contract paths and queries", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: "https://hub.example", fetch: f });
    await c.getUsageWindows({ lane: "work" });
    await c.getUsageWindows();
    await c.listRuns({ lane: "personal", running: true, limit: 10 });
    await c.listRuns({ since: "2026-11-30T00:00:00.000Z" });
    await c.listRuns({ lane: "hub", agent: "agent-maker", limit: 10 });
    await c.runSummary({ lane: "work", days: 7 });
    await c.listPrs({ lane: "work", since: "2026-11-01T00:00:00.000Z" });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "GET /v1/usage/windows?lane=work", "GET /v1/usage/windows", "GET /v1/runs?lane=personal&running=1&limit=10",
      "GET /v1/runs?since=2026-11-30T00%3A00%3A00.000Z", "GET /v1/runs?lane=hub&agent=agent-maker&limit=10", "GET /v1/runs/summary?lane=work&days=7",
      "GET /v1/prs?lane=work&since=2026-11-01T00%3A00%3A00.000Z",
    ]);
  });

  it("device calls are signed and send the body as given", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const d = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    const w = { windows: { five_hour: { pct: 50, resets_at: 1, status: "allowed" } }, source: "stream" as const, observed_at: "2026-11-30T00:00:00Z" };
    await d.putUsageWindows(w);
    const run = { run_key: "1-1", role: "builder" as const, job_id: "j", started_at: "2026-11-30T00:00:00Z", input_tokens: 3 };
    await d.postRun(run);
    await d.runSummary({ days: 1 });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["PUT /d/v1/usage/windows", "POST /d/v1/runs", "GET /d/v1/runs/summary?days=1"]);
    expect(seen.every((s) => s.signed)).toBe(true);
    expect(seen[0].body).toEqual(w);
    expect(seen[1].body).toEqual(run);
  });
});

describe("console terminals (v3.59)", () => {
  it("person terminal calls and ?terminal; device claim sends the terminal", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: "https://hub.example", fetch: f });
    await c.consoleTerminals("hub");
    await c.openTerminal("hub", { name: "quick" });
    await c.renameTerminal("hub", 2, "builds");
    await c.closeTerminal("hub", 2);
    await c.getConsole("hub", 2);
    await c.consoleMessages("hub", { terminal: 2, after: 3 });
    await c.postConsoleMessage("hub", "hi", 2);
    await c.stopConsole("hub", 2);
    await c.resetConsole("hub", 3);
    await c.postConsoleMessage("hub", "one");
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "GET /v1/consoles/hub/terminals", "POST /v1/consoles/hub/terminals", "POST /v1/consoles/hub/terminals/2", "POST /v1/consoles/hub/terminals/2/close",
      "GET /v1/consoles/hub?terminal=2", "GET /v1/consoles/hub/messages?terminal=2&after=3", "POST /v1/consoles/hub/messages?terminal=2",
      "POST /v1/consoles/hub/stop?terminal=2", "POST /v1/consoles/hub/reset?terminal=3", "POST /v1/consoles/hub/messages",
    ]);
    expect(seen.slice(1, 4).map((s) => s.body)).toEqual([{ name: "quick" }, { name: "builds" }, {}]);
    const keys = await generateDeviceKeys();
    const d = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await d.consoleClaim({ terminal: 2 });
    await d.consoleClaim();
    expect(seen.slice(-2).map((s) => [s.path, s.body])).toEqual([["/d/v1/console/claim", { terminal: 2 }], ["/d/v1/console/claim", {}]]);
  });
});


describe("concierge messages (v3.80)", () => {
  it("postConsoleMessage sends via concierge only when given", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: "https://hub.example", fetch: f });
    await c.postConsoleMessage("work", "hi", undefined, { via: "concierge" });
    await c.postConsoleMessage("work", "plain");
    expect(seen.map((s) => [s.path, s.body])).toEqual([
      ["/v1/consoles/work/messages", { text: "hi", via: "concierge" }],
      ["/v1/consoles/work/messages", { text: "plain" }],
    ]);
  });
});

describe("concierge calls (v3.92)", () => {
  it("person calls message and read the concierge console", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: "https://hub.example", fetch: f });
    await c.postConciergeMessage("cancel the canvas job");
    await c.conciergeConsole();
    await c.conciergeMessages({ after: 7 });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /v1/consoles/concierge/messages", "GET /v1/consoles/concierge", "GET /v1/consoles/concierge/messages?after=7"]);
    expect(seen[0].body).toEqual({ text: "cancel the canvas job" });
  });

  it("a hub device claims the concierge console and acts per lane with the turn token on every call", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const d = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await d.consoleClaim({ console: "concierge" });
    expect(seen[0].body).toEqual({ console: "concierge" });
    seen.length = 0;
    const w = d.conciergeLane("tok", "work");
    await w.listJobs({ open: "1" });
    await w.getJob("j1");
    await w.createJob({ lane: "work", path: ".", title: "t", prompt: "p", idempotency_key: "k", flow: "v3" });
    await w.submitJob("j1");
    await w.answer("j1", "q1", "yes");
    await w.approveJob("j1", "ok");
    await w.rejectJob("j1", "no");
    await w.retryJob("j1");
    await w.cancelJob("j1", "old");
    await w.relay("status?");
    await w.console(12);
    const at = "/d/v1/concierge/lanes/work";
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      `GET ${at}/jobs?open=1`, `GET ${at}/jobs/j1`, `POST ${at}/jobs`, `POST ${at}/jobs/j1/submit`, `POST ${at}/jobs/j1/questions/q1/answer`, `POST ${at}/jobs/j1/approve`,
      `POST ${at}/jobs/j1/reject`, `POST ${at}/jobs/j1/retry`, `POST ${at}/jobs/j1/cancel`, `POST ${at}/console/messages`, `GET ${at}/console?after=12`,
    ]);
    expect(seen.every((s) => s.signed && s.token === "tok")).toBe(true);
    expect([seen[4].body, seen[5].body, seen[7].body, seen[9].body]).toEqual([{ answer: "yes" }, { note: "ok" }, {}, { text: "status?" }]);
  });
});
