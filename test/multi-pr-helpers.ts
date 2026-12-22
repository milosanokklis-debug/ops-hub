import { env } from "cloudflare:test";
import { expect } from "vitest";
import { call, deviceCall, type TestDevice } from "./helpers";
import { tick } from "./loop-helpers";

const SECRET = "test-github-secret";
let seq = 0;

export const prUrl = (repo = "o/main") => `https://github.com/${repo}/pull/${Date.now() % 100_000}${++seq}`;

/** A signed pull_request webhook, processed by the minute timer. */
export async function prEvent(url: string, action: string, merged = false): Promise<void> {
  const body = JSON.stringify({ action, pull_request: { html_url: url, merged, number: 1 } });
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const r = await call(new Request("https://hub.test/p/github", {
    method: "POST", body,
    headers: {
      "content-type": "application/json", "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": crypto.randomUUID(),
      "X-Hub-Signature-256": "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join(""),
    },
  }));
  expect(r.status).toBe(202);
  await tick(Date.now());
}

/** An approved v3 job in `building` held by `d` under a live lease, straight in D1. */
export async function buildingJob(d: TestDevice, over: Record<string, unknown> = {}): Promise<string> {
  const id = crypto.randomUUID();
  const at = new Date().toISOString();
  const job = {
    id, lane: d.lane, repo: "o/main", path: ".", title: "PR job", prompt: "p", idempotency_key: id, state: "building", attempts: 0,
    claimed_by: d.id, lease_expires_at: new Date(Date.now() + 600_000).toISOString(), created_at: at, updated_at: at, flow: "v3",
    agent: "ops-builder", tier: "opus", mode: "light", branch: `ops/${id}`, ...over,
  };
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO jobs (${Object.keys(job).join(", ")}) VALUES (${Object.keys(job).map(() => "?").join(", ")})`).bind(...Object.values(job)),
    env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'person', 'job.approved', ?, '{\"state\":\"approved\"}')").bind(at, id),
  ]);
  return id;
}

/** The job reports review with its PRs; the first is pr_url. */
export async function review(d: TestDevice, id: string, ...prs: string[]): Promise<void> {
  expect((await deviceCall(d, "POST", `/queue/${id}/report`, { note: "PRs open", state: "review", pr_url: prs[0], pr_urls: prs })).status).toBe(200);
}

export const jobRow = async (id: string) => (await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first<Record<string, unknown>>())!;
export const prRow = (url: string) => env.DB.prepare("SELECT * FROM job_prs WHERE url = ?").bind(url).first<Record<string, unknown>>();
