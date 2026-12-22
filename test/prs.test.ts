import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { call, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { tick } from "./loop-helpers";

const SECRET = "test-github-secret";

async function hook(payload: unknown) {
  const body = JSON.stringify(payload);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const sig = "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const r = await call(new Request("https://hub.test/p/github", {
    method: "POST", body,
    headers: { "content-type": "application/json", "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": crypto.randomUUID(), "X-Hub-Signature-256": sig },
  }));
  expect(r.status).toBe(202);
}
const pr = (url: string, action: string, merged = false) => ({ action, pull_request: { html_url: url, merged, number: 1 } });

/** A v3 job in building held by `d` (lease live), straight in D1. */
async function building(d: TestDevice, repo = "o/main"): Promise<string> {
  const id = crypto.randomUUID();
  const at = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, claimed_by, lease_expires_at, created_at, updated_at, flow)
     VALUES (?, ?, ?, '.', 'PR job', 'p', ?, 'building', 0, ?, ?, ?, ?, 'v3')`,
  ).bind(id, d.lane, repo, id, d.id, new Date(Date.now() + 600_000).toISOString(), at, at).run();
  return id;
}

const n = () => Math.floor(Math.random() * 1e6);
const row = (url: string) => env.DB.prepare("SELECT * FROM job_prs WHERE url = ?").bind(url).first<Record<string, unknown>>();

describe("v3.18 PR record", () => {
  it("records each GitHub PR url when a job first reports it (progress, report, complete), repo from the url", async () => {
    const w = await makeDevice("work");
    const id = await building(w);
    const a = `https://github.com/o/main/pull/${n()}`;
    const b = `https://github.com/o/side/pull/${n()}`;
    expect((await deviceCall(w, "POST", `/queue/${id}/progress`, { text: "PR open", pr_url: a })).status).toBe(200);
    const first = await row(a);
    expect(first).toMatchObject({ job_id: id, repo: "o/main", lane: "work", state: "open", merged_at: null, closed_at: null });
    expect((await deviceCall(w, "POST", `/queue/${id}/report`, { note: "both", state: "review", pr_urls: [a, b] })).status).toBe(200);
    expect(await row(b)).toMatchObject({ repo: "o/side", state: "open" });
    // opened_at stays the first time the hub saw it.
    expect((await row(a))!.opened_at).toBe(first!.opened_at);
    // Free text in pr_url is not a PR.
    expect((await deviceCall(w, "POST", `/queue/${id}/report`, { note: "x", pr_url: "see chat" })).status).toBe(200);
    expect(await row("see chat")).toBeNull();
    const c = `https://github.com/o/third/pull/${n()}`;
    expect((await deviceCall(w, "POST", `/queue/${id}/complete`, { result: "done", pr_urls: [a, b, c], merged_prs: [a, b, c] })).status).toBe(200);
    expect(await row(c)).toMatchObject({ repo: "o/third", state: "merged" });
  });

  it("a failed write records nothing", async () => {
    const w = await makeDevice("work");
    const other = await makeDevice("work");
    const id = await building(w);
    const a = `https://github.com/o/main/pull/${n()}`;
    expect((await deviceCall(other, "POST", `/queue/${id}/progress`, { text: "not mine", pr_url: a })).status).toBe(409);
    expect(await row(a)).toBeNull();
  });

  it("the webhook moves state: closed without merge, reopened, merged (and merged still marks the job done)", async () => {
    const w = await makeDevice("work");
    const id = await building(w);
    const a = `https://github.com/o/main/pull/${n()}`;
    await deviceCall(w, "POST", `/queue/${id}/report`, { note: "PR", state: "review", pr_url: a });
    await hook(pr(a, "closed"));
    await tick(Date.now());
    expect(await row(a)).toMatchObject({ state: "closed", closed_at: expect.any(String), merged_at: null });
    await hook(pr(a, "reopened"));
    await tick(Date.now());
    expect(await row(a)).toMatchObject({ state: "open", closed_at: null });
    await hook(pr(a, "closed", true));
    await tick(Date.now());
    expect(await row(a)).toMatchObject({ state: "merged", merged_at: expect.any(String), closed_at: expect.any(String) });
    expect((await env.DB.prepare("SELECT state FROM jobs WHERE id = ?").bind(id).first<{ state: string }>())!.state).toBe("done");
    // A merged PR does not go back to closed.
    await hook(pr(a, "closed"));
    await tick(Date.now());
    expect(await row(a)).toMatchObject({ state: "merged" });
  });

  it("opened and closed for a url no job reported are ignored", async () => {
    const u = `https://github.com/o/none/pull/${n()}`;
    await hook(pr(u, "opened"));
    await hook(pr(u, "closed"));
    await hook(pr(u, "closed", true));
    await tick(Date.now());
    expect(await row(u)).toBeNull();
  });

  it("GET /prs is lane-scoped and filters by since", async () => {
    const w = await makeDevice("work");
    const p = await makeDevice("personal");
    const wu = `https://github.com/o/w/pull/${n()}`;
    const pu = `https://github.com/o/p/pull/${n()}`;
    await deviceCall(w, "POST", `/queue/${await building(w, "o/w")}/progress`, { text: "x", pr_url: wu });
    await deviceCall(p, "POST", `/queue/${await building(p, "o/p")}/progress`, { text: "x", pr_url: pu });
    await env.DB.prepare("INSERT INTO job_prs (url, job_id, repo, lane, opened_at, state) VALUES ('https://github.com/o/w/pull/1', 'j', 'o/w', 'work', '2020-01-01T00:00:00.000Z', 'open')").run();
    const urls = async (r: Response) => ((await r.json()) as { url: string }[]).map((x) => x.url);
    const work = await urls(await personCall("GET", "/prs?lane=work"));
    expect(work).toEqual(expect.arrayContaining([wu, "https://github.com/o/w/pull/1"]));
    expect(work).not.toContain(pu);
    const recent = await urls(await personCall("GET", `/prs?lane=work&since=${encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString())}`));
    expect(recent).toContain(wu);
    expect(recent).not.toContain("https://github.com/o/w/pull/1");
    const rows = (await (await deviceCall(p, "GET", "/prs")).json()) as Record<string, unknown>[];
    expect(rows.map((r) => r.url)).toEqual([pu]);
    expect(rows[0]).toMatchObject({ job_title: "PR job", job_state: "building", repo: "o/p", lane: "personal", state: "open" });
    expect((await deviceCall(p, "GET", "/prs?lane=work")).status).toBe(403);
  });
});
