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
