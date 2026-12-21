import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { call } from "./helpers";
import { tick } from "./loop-helpers";

const SECRET = "test-github-secret";

async function hook(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const sig = "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return call(new Request("https://hub.test/p/github", {
    method: "POST", body,
    headers: { "content-type": "application/json", "X-GitHub-Event": event, "X-GitHub-Delivery": crypto.randomUUID(), "X-Hub-Signature-256": sig },
  }));
}

const run = (branch: string, conclusion: string, action = "completed") => ({
  action,
  repository: { full_name: "milosanokklis-debug/ops-hub", default_branch: "main" },
  workflow_run: { name: "CI", head_branch: branch, conclusion, html_url: `https://github.com/milosanokklis-debug/ops-hub/actions/runs/${branch.length}` },
});

describe("v3.41 workflow_run webhook -> ci_status", () => {
  it("keeps the last completed run on the default branch; feature branches and other actions change nothing", async () => {
    expect((await hook("workflow_run", run("feature/x", "failure"))).status).toBe(202);
    expect((await hook("workflow_run", run("main", "failure", "requested"))).status).toBe(202);
    await tick(Date.now());
    expect((await env.DB.prepare("SELECT count(*) AS n FROM ci_status").first<{ n: number }>())?.n).toBe(0);
    const results = (await env.DB.prepare("SELECT result FROM webhook_deliveries WHERE event = 'workflow_run' ORDER BY result").all()).results;
    expect(results).toEqual([{ result: "ignored" }, { result: "ignored" }]);

    expect((await hook("workflow_run", run("main", "failure"))).status).toBe(202);
    await tick(Date.now());
    expect(await env.DB.prepare("SELECT repo, workflow, branch, conclusion, run_url FROM ci_status").all().then((r) => r.results)).toEqual([
      { repo: "milosanokklis-debug/ops-hub", workflow: "CI", branch: "main", conclusion: "failure", run_url: "https://github.com/milosanokklis-debug/ops-hub/actions/runs/4" },
    ]);
  });
});

describe("a669afb0: processed webhook deliveries are kept 2 days", () => {
  it("at minute 0 a 3-day-old processed delivery goes, a 1-day-old one stays, and a merged PR still marks its job done and sets ci_status", async () => {
    const H = 3_600_000;
    const T = Math.floor(Date.now() / H) * H;
    const at = new Date(T - H).toISOString();
    const prUrl = "https://github.com/milosanokklis-debug/ops-hub/pull/9001";
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, pr_url)
        VALUES ('keep-j', 'work', 'milosanokklis-debug/ops-hub', '.', 't', 'p', 'keep-j', 'review', 0, ?1, ?1, 'v3', ?2)`).bind(at, prUrl),
      ...[["keep-1d", 1], ["keep-3d", 3]].map(([id, days]) => env.DB.prepare(
        "INSERT INTO webhook_deliveries (id, event, payload, received_at, processed_at, result) VALUES (?1, 'pull_request', '{}', ?2, ?2, 'ignored')",
      ).bind(id, new Date(T - (days as number) * 24 * H).toISOString())),
    ]);
    expect((await hook("pull_request", { action: "closed", pull_request: { html_url: prUrl, merged: true, number: 9001 } })).status).toBe(202);
    expect((await hook("workflow_run", run("main", "success"))).status).toBe(202);
    await tick(T);
    const kept = (await env.DB.prepare("SELECT id FROM webhook_deliveries WHERE id LIKE 'keep-%' ORDER BY id").all()).results;
    expect(kept).toEqual([{ id: "keep-1d" }]);
    expect(await env.DB.prepare("SELECT state FROM jobs WHERE id = 'keep-j'").first("state")).toBe("done");
    expect(await env.DB.prepare("SELECT conclusion FROM ci_status WHERE branch = 'main'").first("conclusion")).toBe("success");
  });
});
