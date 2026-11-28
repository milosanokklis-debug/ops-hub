import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { call, countRows, deviceCall, makeDevice, personCall } from "./helpers";
import { callWith, tick } from "./loop-helpers";

const SECRET = "test-github-secret";

async function sig(body: string, secret = SECRET) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hook(event: string, payload: unknown, o: { delivery?: string; signature?: string | null } = {}) {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { "content-type": "application/json", "X-GitHub-Event": event, "X-GitHub-Delivery": o.delivery ?? crypto.randomUUID() };
  const s = o.signature === undefined ? await sig(body) : o.signature;
  if (s !== null) headers["X-Hub-Signature-256"] = s;
  return new Request("https://hub.test/p/github", { method: "POST", headers, body });
}

const pr = (url: string, merged: boolean, action = "closed") => ({ action, pull_request: { html_url: url, merged, number: 7 } });

/** A work job held in review by a device, with pr_url set through report. */
async function jobInReview(prUrl: string) {
  const w = await makeDevice("work");
  const key = crypto.randomUUID();
  await personCall("POST", "/jobs", { lane: "work", repo: `o/r-${key}`, path: ".", title: "Fix CI", prompt: "p", idempotency_key: key, flow: "v1" });
  let job: { id: string; idempotency_key: string } | null = null;
  for (let i = 0; i < 20 && job?.idempotency_key !== key; i++) {
    const r = await deviceCall(w, "POST", "/queue/claim");
    if (r.status !== 200) break;
    job = (await r.json()) as { id: string; idempotency_key: string };
  }
  expect(job?.idempotency_key).toBe(key);
  const rep = await deviceCall(w, "POST", `/queue/${job!.id}/report`, { note: "PR open", state: "review", pr_url: prUrl });
  expect(rep.status).toBe(200);
  expect(await rep.json()).toMatchObject({ state: "review", pr_url: prUrl });
  return job!.id;
}

const state = async (id: string) => (await env.DB.prepare("SELECT state FROM jobs WHERE id = ?").bind(id).first<{ state: string }>())!.state;

describe("GitHub webhook", () => {
  it("AC-10.1 a signed merged-PR event is queued (202) and marks the job done by github", async () => {
    const url = `https://github.com/o/r/pull/${crypto.randomUUID().slice(0, 6)}`;
    const id = await jobInReview(url);
    const r = await call(await hook("pull_request", pr(url, true)));
    expect(r.status).toBe(202);
    expect(await state(id)).toBe("review");
    await tick(Date.now());
    expect(await state(id)).toBe("done");
    const ev = (await (await personCall("GET", "/events?type=job.done")).json()) as { subject_id: string; actor: string }[];
    expect(ev.find((e) => e.subject_id === id)?.actor).toBe("github");
    const ping = await call(await hook("ping", { zen: "Keep it logically awesome." }));
    expect(ping.status).toBe(200);
  });

  it("AC-10.2 a bad or missing signature, or no secret, is 401 and stores nothing", async () => {
    const before = await countRows("webhook_deliveries");
    const body = pr("https://github.com/o/r/pull/1", true);
    expect((await call(await hook("pull_request", body, { signature: null }))).status).toBe(401);
    expect((await call(await hook("pull_request", body, { signature: await sig("other body") }))).status).toBe(401);
    expect((await call(await hook("pull_request", body, { signature: await sig(JSON.stringify(body), "wrong") }))).status).toBe(401);
    expect((await call(await hook("pull_request", body, { signature: "sha256=zz" }))).status).toBe(401);
    expect((await callWith(await hook("pull_request", body), { GITHUB_WEBHOOK_SECRET: "" }))).toHaveProperty("status", 401);
    expect((await callWith(await hook("pull_request", body), { GITHUB_WEBHOOK_SECRET: undefined }))).toHaveProperty("status", 401);
    expect(await countRows("webhook_deliveries")).toBe(before);
    expect((await call(new Request("https://hub.test/p/github", { method: "GET" }))).status).toBe(405);
  });

  it("AC-10.3 the same delivery id twice is stored once", async () => {
    const delivery = crypto.randomUUID();
    const body = pr("https://github.com/o/r/pull/99", false);
    expect((await call(await hook("pull_request", body, { delivery }))).status).toBe(202);
    expect((await call(await hook("pull_request", body, { delivery }))).status).toBe(202);
    expect(await countRows("webhook_deliveries", "id = ?", delivery)).toBe(1);
  });

  it("AC-10.4 a closed but unmerged PR leaves the job unchanged", async () => {
    const url = `https://github.com/o/r/pull/${crypto.randomUUID().slice(0, 6)}`;
    const id = await jobInReview(url);
    expect((await call(await hook("pull_request", pr(url, false)))).status).toBe(202);
    await tick(Date.now());
    expect(await state(id)).toBe("review");
  });
});
