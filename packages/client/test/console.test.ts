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
    expect(t.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "POST /d/v1/console/messages", "POST /d/v1/console/state", "POST /d/v1/console/renew", "POST /d/v1/console/finish",
      "GET /d/v1/console/jobs?state=building", "GET /d/v1/console/jobs/j%201", "POST /d/v1/console/jobs", "POST /d/v1/console/jobs/j1/submit",
      "POST /d/v1/console/jobs/j1/approve", "POST /d/v1/console/jobs/j1/reject", "POST /d/v1/console/jobs/j1/cancel", "POST /d/v1/console/jobs/j1/flags",
      "POST /d/v1/console/jobs/j1/flags/helpmee/clear", "POST /d/v1/console/jobs/j1/questions/q1/answer",
    ]);
    expect(t.seen.every((s) => s.signed && s.token === "tok-1")).toBe(true);
    expect(t.seen[0].body).toEqual({ messages: [{ kind: "text", body: { text: "hi" }, id: "m1" }] });
    expect(t.seen[3].body).toEqual({ outcome: "done", session_id: "s1" });
    expect(t.seen[8].body).toEqual({ note: "ok" });
    expect(t.seen[13].body).toEqual({ answer: "yes" });
  });

  it("AC-6.3 the client package is version 0.8.0", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(pkg.version).toBe("0.8.0");
  });
});
