import type { Lane } from "./auth";
import { HttpError } from "./http";

/** v3.38: the repos hub-lane work may use until the owner changes the list. */
export const DEFAULT_HUB_REPOS = [
  "milosanokklis-debug/ops-controller",
  "milosanokklis-debug/ops-hub",
  "milosanokklis-debug/ops-pc-agents",
  "milosanokklis-debug/personal-planner",
];

export const MAX_HUB_REPOS = 50;

/** v3.38: the hub-lane repo allowlist (kv key `hub_repos`, apart from Settings). */
export async function loadHubRepos(db: D1Database): Promise<string[]> {
  const row = await db.prepare("SELECT value FROM kv WHERE key = 'hub_repos'").first<{ value: string }>();
  return row ? (JSON.parse(row.value) as string[]) : DEFAULT_HUB_REPOS;
}

/** v3.38: on the hub lane, 403 not_hub_repo for the first repo outside hub_repos (case-insensitive); other lanes pass. */
export async function assertHubRepos(db: D1Database, lane: Lane, repos: string[]): Promise<void> {
  if (lane !== "hub") return;
  const allowed = new Set((await loadHubRepos(db)).map((r) => r.toLowerCase()));
  const bad = repos.find((r) => !allowed.has(r.toLowerCase()));
  if (bad !== undefined) throw new HttpError(403, "not_hub_repo", `${bad} is not in hub_repos`);
}
