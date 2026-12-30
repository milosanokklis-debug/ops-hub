/** GitHub webhook (contract v2.10): verify, store once per delivery, process in the timer. */
import { HttpError, json } from "./http";
import { AFTER_MERGE_PROVEN, closeQuestions, JOB_DATA, jobPrs } from "./routes/jobs/shared";
import { eventFor, newToken } from "./events";
import { iso } from "./time";
import { badBody } from "./validate";

const enc = new TextEncoder();

const badSig = () => new HttpError(401, "bad_proof", "bad GitHub signature");

function unhex(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-f]{64}$/.test(s)) return null;
  return Uint8Array.from(s.match(/../g)!, (h) => parseInt(h, 16));
}

/** X-Hub-Signature-256 = "sha256=" + hex HMAC-SHA256(raw body). crypto.subtle.verify compares in constant time. */
async function verify(secret: string | undefined, header: string | null, raw: Uint8Array<ArrayBuffer>): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const mac = unhex(header.slice(7));
  if (!mac) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, mac, raw);
}

/** `raw` is the body exactly as GitHub sent and signed it; `body` is its text. */
export async function githubHook(env: Env, request: Request, raw: Uint8Array<ArrayBuffer>, body: string, nowMs: number): Promise<Response> {
  if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "POST only");
  if (!(await verify(env.GITHUB_WEBHOOK_SECRET, request.headers.get("X-Hub-Signature-256"), raw))) throw badSig();
  const event = request.headers.get("X-GitHub-Event") ?? "";
  const delivery = request.headers.get("X-GitHub-Delivery") ?? "";
  if (!event || !delivery || delivery.length > 200) throw badBody("X-GitHub-Event and X-GitHub-Delivery are required");
  if (event === "ping") return json({ ok: true });
  // Only pull_request and (v3.41) workflow_run events are ever used; others are acknowledged and not stored.
  if (event !== "pull_request" && event !== "workflow_run") return json({ queued: false }, 202);
  await env.DB.prepare("INSERT INTO webhook_deliveries (id, event, payload, received_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING")
    .bind(delivery, event, body, iso(nowMs)).run();
  return json({ queued: true }, 202);
}

// a669afb0: 2 days, not 30: a processed delivery is only looked at again while debugging a recent merge.
const KEEP_MS = 2 * 24 * 3_600_000;

/** Processes stored deliveries: a merged pull_request keeps job_prs (v3.18) and marks a job done with its last unsettled PR (actor github). True when one was processed. */
export async function processDeliveries(env: Env, nowMs: number): Promise<boolean> {
  const db = env.DB;
  const now = iso(nowMs);
  // a669afb0: the retention prunes run hourly (minute 0), so a minute with nothing to process reads ~0 rows.
  if (new Date(nowMs).getUTCMinutes() === 0) {
    await db.batch([
      db.prepare("DELETE FROM webhook_deliveries WHERE processed_at IS NOT NULL AND processed_at < ?").bind(iso(nowMs - KEEP_MS)),
      // One-tap links expire after 7 days, so their use records can go after 8.
      db.prepare("DELETE FROM link_uses WHERE at < ?").bind(iso(nowMs - 8 * 24 * 3_600_000)),
    ]);
  }
  const { results } = await db.prepare("SELECT id, event, payload FROM webhook_deliveries WHERE processed_at IS NULL ORDER BY received_at LIMIT 50")
    .all<{ id: string; event: string; payload: string }>();
  for (const d of results) {
    try {
      await processOne(db, d, now);
    } catch (e) {
      // One bad delivery never blocks the rest: it is marked and logged, not retried.
      console.error("github delivery", d.id, e);
      await db.prepare("UPDATE webhook_deliveries SET processed_at = ?, result = 'error' WHERE id = ?").bind(now, d.id).run();
    }
  }
  return results.length > 0;
}

async function processOne(db: D1Database, d: { id: string; event: string; payload: string }, now: string): Promise<void> {
  let result = "ignored";
  const stmts: D1PreparedStatement[] = [];
  try {
    const p = JSON.parse(d.payload) as {
      action?: string; pull_request?: { html_url?: string; merged?: boolean };
      repository?: { full_name?: string; default_branch?: string };
      workflow_run?: { name?: string; head_branch?: string; conclusion?: string | null; html_url?: string };
    };
    // v3.41: the last completed workflow run on a repo's default branch.
    const w = p.workflow_run;
    if (d.event === "workflow_run" && p.action === "completed" && w?.head_branch === p.repository?.default_branch
      && typeof p.repository?.full_name === "string" && typeof w?.name === "string" && typeof w.head_branch === "string") {
      stmts.push(db.prepare(
        `INSERT INTO ci_status (repo, workflow, branch, conclusion, run_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, workflow) DO UPDATE SET branch = excluded.branch, conclusion = excluded.conclusion, run_url = excluded.run_url, updated_at = excluded.updated_at`,
      ).bind(p.repository.full_name, w.name, w.head_branch, w.conclusion ?? null, w.html_url ?? null, now));
      result = "ci_status";
    }
    // v3.114: a completed run on a job's branch counts on that job; a draft PR's skipped run did no work (v3.116). updated_at stays: GET /jobs/history sorts by it.
    const jobId = /^ops\/(.+)$/.exec(String(w?.head_branch))?.[1];
    if (d.event === "workflow_run" && p.action === "completed" && w?.conclusion !== "skipped" && jobId && typeof p.repository?.full_name === "string") {
      stmts.push(db.prepare(
        `UPDATE jobs SET ci_runs = ci_runs + 1 WHERE id = ?1
           AND (lower(repo) = lower(?2) OR EXISTS (SELECT 1 FROM json_each(COALESCE(related_repos, '[]')) WHERE lower(value) = lower(?2)))`,
      ).bind(jobId, p.repository.full_name));
      result = "ci_runs";
    }
    const url = p.pull_request?.html_url;
    if (d.event === "pull_request" && p.action === "closed" && p.pull_request?.merged === true && typeof url === "string") {
      const token = newToken();
      const m = { at: now, actor: "github", type: "job.done" };
      stmts.push(
        db.prepare("UPDATE job_prs SET state = 'merged', merged_at = COALESCE(merged_at, ?), closed_at = COALESCE(closed_at, ?) WHERE url = ?").bind(now, now, url),
        // A v3 job ends with its last unsettled PR; one still building with related repos may have a PR it has not reported yet, and an open after-merge item keeps it (v3.101).
        db.prepare(
          `UPDATE jobs SET state = 'done', lease_expires_at = NULL, closed_at = ?1, updated_at = ?1, wtoken = ?2
           WHERE state NOT IN ('done', 'dead')
             AND (pr_url = ?3 OR (flow = 'v3' AND state != 'failed' AND (instr(pr_urls, json_quote(?3)) > 0 OR id IN (SELECT job_id FROM job_prs WHERE url = ?3))))
             AND (flow != 'v3' OR (NOT (state = 'building' AND COALESCE(related_repos, '[]') != '[]')
               AND (SELECT p.open FROM (${jobPrs("'[]'", "json_array(?3)")}) p) = '[]' AND ${AFTER_MERGE_PROVEN}))`,
        ).bind(now, token, url),
        eventFor(db, "jobs", token, m, JOB_DATA),
        ...closeQuestions(db, token, { ...m, type: "question.closed" }),
      );
      result = "merged";
    }
    // v3.18: the PR record (job_prs). Only urls a job already reported have a row; others change nothing.
    if (d.event === "pull_request" && typeof url === "string") {
      if (p.action === "closed" && p.pull_request?.merged !== true) {
        stmts.push(db.prepare("UPDATE job_prs SET state = 'closed', closed_at = ? WHERE url = ? AND state = 'open'").bind(now, url));
        result = "closed";
      } else if (p.action === "reopened" || p.action === "opened") {
        stmts.push(db.prepare("UPDATE job_prs SET state = 'open', closed_at = NULL, dropped_at = NULL, dropped_reason = NULL WHERE url = ? AND state = 'closed'").bind(url));
        result = p.action;
      }
    }
  } catch {
    result = "bad_payload";
  }
  stmts.push(db.prepare("UPDATE webhook_deliveries SET processed_at = ?, result = ? WHERE id = ?").bind(now, result, d.id));
  await db.batch(stmts);
}
