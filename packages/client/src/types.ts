/** Objects of the ops-hub Shared contract v1. */
export type Lane = "personal" | "work" | "hub";
export type TaskSource = "canvas" | "gmail" | "scholarship" | "manual";
export type TaskKind = "homework" | "email" | "application" | "personal";
export type TaskStatus = "open" | "in_progress" | "done" | "dropped";
export type JobState = "ready" | "claimed" | "questions" | "running" | "review" | "done" | "failed" | "dead"
  // v3 (contract v3.1)
  | "draft" | "qualifying" | "needs_answers" | "awaiting_approval" | "approved" | "building"
  // v3.24: a cancelled job reads as cancelled (stored as failed with a "cancelled" note)
  | "cancelled";

export interface Task {
  id: string;
  source: TaskSource;
  source_id: string;
  lane: Lane;
  kind: TaskKind;
  title: string;
  url: string | null;
  due_at: string | null;
  estimate_min: number | null;
  status: TaskStatus;
  important: boolean;
  meta: Record<string, unknown>;
}
export type TaskInput = Omit<Task, "id">;
export type TaskPatch = Partial<Pick<Task, "status" | "estimate_min" | "due_at">>;
export interface TaskFilter { status?: TaskStatus; kind?: TaskKind; lane?: Lane; important?: boolean; due_before?: string }

export interface Question {
  id: string;
  job_id: string;
  text: string;
  answer: string | null;
  asked_at: string;
  answered_at: string | null;
  /** v3 (v3 jobs only): owner or steven, and who answered. */
  audience?: "owner" | "steven";
  answered_by?: string | null;
}

export type FlagKind = "stalled" | "question" | "helpmee" | "devops" | "usage";
/** v3.6 */
export interface Flag { id: string; job_id: string; kind: FlagKind; reason: string; set_by: string; set_at: string; cleared_at: string | null; cleared_by: string | null }
/** v3.8 */
export interface ProgressEntry { id: string; job_id: string; at: string; actor: string; text: string; issue_url: string | null; pr_url: string | null; step: number | null; of: number | null }

/** v3.57: a scheduled job's time or trigger (UTC ISO times). due_at is null while the after-job is not done. */
export interface JobSchedule { start_at: string | null; after_job_id: string | null; after_delay_min: number | null; trigger_failed: boolean; released_at: string | null; due_at: string | null }

export interface Job {
  id: string;
  lane: Lane;
  /** v3.51: null until the Qualifier picks it */
  repo: string | null;
  path: string;
  title: string;
  prompt: string;
  idempotency_key: string;
  state: JobState;
  lease_expires_at: string | null;
  attempts: number;
  pr_url: string | null;
  note: string | null;
  questions: Question[];
  /** v3.2: present on v3 jobs only (v1 jobs keep exactly the v1 fields). */
  flow?: "v3";
  handoff?: string | null;
  /** v3.63: when the handoff was last stored (qualify or fix-job create); null without a handoff. */
  handoff_at?: string | null;
  /** v3.67: the agent the owner picked at create; null when not picked. Absent from an older hub. */
  requested_agent?: Agent | null;
  brief?: string | null;
  agent?: string | null;
  tier?: Tier | null;
  /** Build mode: light or critical. Null only before qualification. */
  mode?: Mode | null;
  reasoning?: string | null;
  decision_note?: string | null;
  session_ref?: string | null;
  branch?: string | null;
  last_activity_at?: string | null;
  /** v3.90: when the job was created (v3 jobs; absent from an older hub). */
  created_at?: string;
  /** v3.11: who created the job (device:<id>, person:<email> or service:<name>); null for old jobs. */
  created_by?: string | null;
  flags?: Flag[];
  progress?: ProgressEntry[];
  /** v3.47: in a job list, true when progress holds only the latest 20 entries of an open job (GET /jobs/:id has them all). */
  progress_truncated?: boolean;
  /** Multi-repo (v3 jobs only): other owner/name repos the job touches (at most 5). */
  related_repos?: string[];
  /** Every PR the job opened, one per repo; pr_url stays the primary repo's. */
  pr_urls?: string[];
  /** v3.101: the steps ("3") and Done-when items ("done:2") proven only after the merge; the job is not done before. */
  after_merge?: string[];
  /** v3.106: the after-merge items the owner ended the job without, never proven; null for any other job. Absent from an older hub. */
  not_met?: NotMet | null;
  /** v3.103: 0 (most urgent) to 3; a waiting job with a lower number is claimed first. Absent from an older hub. */
  priority?: Priority;
  /** v3.103: the board the job is on: its project's id, else a standing board's. Absent from an older hub. */
  board_id?: string;
  /** repo followed by related_repos: every repo the job touches, so a device can lock them all. */
  repos?: string[];
  /** v3.25: plan (the owner shapes the plan with the Qualifier and allows the merge) or auto. Absent from an older hub. */
  drive?: Drive;
  /** v3.25: when and by whom a PLAN job's merge was allowed; null until then (always null for auto). */
  merge_allowed_at?: string | null;
  merge_allowed_by?: string | null;
  /** v3.27: the project the job belongs to, its section key, and its role there; null outside a project. */
  project_id?: string | null;
  section_key?: string | null;
  project_role?: ProjectRole | null;
  /** v3.42: the auditor key of an audit job (claim stage `audit`); null otherwise. Absent from an older hub. */
  auditor?: string | null;
  /** v3.49: the one target of an auditor's test run; null otherwise. Absent from an older hub. */
  test_target?: string | null;
  /** v3.57: the job's schedule; null when it has none. Absent from an older hub. */
  scheduled?: JobSchedule | null;
  /** v3.25: the chat's last seq, the owner messages its Qualifier has not read, and the seq it read up to. */
  chat?: JobChatSummary;
  /** v3.32: the Qualifier's size estimate; null when it gave none. Absent from an older hub. */
  estimate?: Estimate | null;
  /** v3.64: the Qualifier's infra estimate (work lane); null when none. Absent from an older hub. */
  infra_estimate?: InfraEstimate | null;
  /** v3.64: QA Kevin's final infra numbers at a PR head; null until he records them. Absent from an older hub. */
  infra_review?: InfraReview | null;
}
/** v3.64: dollars a month, Grafana queries a day, active series, logs and traces GB a month, MB a month, ms at p95; each 0 to 1e9. */
export interface InfraNumbers { cost_usd_month: number; grafana_queries_day: number; grafana_active_series: number; grafana_logs_gb_month: number; grafana_traces_gb_month: number; storage_mb_month: number; latency_ms_p95: number }
/** v3.64: one line each, 1 to 300 characters. */
export interface InfraBasis { cost: string; grafana: string; storage: string; latency: string }
/** v3.64: the three Grafana free-plan metrics. */
export interface GrafanaUsage { active_series: number; logs_gb_month: number; traces_gb_month: number }
export interface InfraCaps { cost_usd_month: number; grafana_free: GrafanaUsage; grafana_baseline: GrafanaUsage }
/** v3.64: set by the hub: the owner's (infra-approve) or a task quote BigBossSteven found in the prompt or handoff. */
export interface InfraApproval { by: string; source: "owner" | "task"; at: string; quote?: string }
/** v3.64: on qualify without approval; grafana_others is the other work-lane jobs' Grafana total when it was made. */
export interface InfraEstimateInput extends InfraNumbers { basis: InfraBasis; caps: InfraCaps; grafana_others?: GrafanaUsage }
export interface InfraEstimate extends InfraEstimateInput { approval: InfraApproval | null }
export interface InfraReviewInput { reviewer: string; sha: string; pr: string; final: InfraNumbers; basis: InfraBasis; agree: boolean; verdict: "PASS" | "FAIL"; grafana_others?: GrafanaUsage; approval?: { source: "task"; quote: string } | null }
export interface InfraReview extends Omit<InfraReviewInput, "approval"> { approval: InfraApproval | null }
/** v3.32: a job's size against past done jobs. */
export interface Estimate { bucket: "S" | "M" | "L" | "XL"; /** one line */ reason: string; /** at most 10 */ basis_job_ids: string[]; low_confidence: boolean; /** v3.35: both or neither, whole minutes 1 to 2880, min <= max */ min_minutes?: number; max_minutes?: number }
/** v3.32: one done job of GET /jobs/history. Minutes have one decimal; builder_minutes is null when no builder run reported a duration. */
export interface JobHistoryItem {
  id: string; repo: string; title: string; agent: string | null; tier: Tier | null; mode: Mode | null; steps: number | null;
  builder_minutes: number | null; wall_minutes: number | null; rejects: number; retries: number; estimate: Estimate | null; project_role: ProjectRole | null;
  /** v3.120: only with detail or job; ended runs that reported no cost. Absent from an older hub. */
  runs_without_cost?: number;
}
/** v3.32: repo is owner/name; limit 1 to 200, default 50. */
export interface JobHistoryFilter { repo?: string; limit?: number }
export type Drive = "plan" | "auto";
/** v3.27: a project job plans the project, builds one of its sections, or is a change the owner started by hand. */
export type ProjectRole = "plan" | "section" | "change";
/** v3.25: one message of a PLAN job's chat; body is data for display (`{text}` for text, the tool row for tool). */
export interface JobChatMessage { seq: number; job_id: string; role: "owner" | "qualifier" | "system"; kind: "text" | "tool" | "status" | "error"; body: Record<string, unknown>; actor: string | null; created_at: string }
/** A Qualifier device's chat message; `id` makes a retried batch safe. */
export interface JobChatInput { kind: "text" | "tool" | "status" | "error"; body: Record<string, unknown>; id?: string }
export interface JobChatSummary { last_seq: number; unread_owner: number; read_seq: number }
/** v3.67: the Builder definitions a job may name. */
export type Agent = "ops-builder" | "ui-builder" | "local-builder" | "ui-forge" | "agent-researcher" | "agent-maker" | "ui-tokens" | "ui-components" | "ui-layout" | "ui-state" | "ui-qa";
/** v3.67: GET /agents; `deprecated` agents stay valid. */
export interface AgentsInfo { agents: Agent[]; deprecated: Agent[] }
export type Tier = "opus" | "sonnet";
export type Mode = "light" | "critical";
/** v3.78: the kinds of a job proof. */
export type JobProofKind = "test-red" | "test-green" | "lint" | "typecheck" | "ci" | "commit" | "screenshot" | "command" | "file" | "simplicity" | "rerun" | ClaimProofKind;
/** v3.82: a verdict's, answer's or fix's proof record; its excerpt is the JSON of its ClaimProofItem list (at most 4000 characters). */
export type ClaimProofKind = "qa" | "review" | "answer" | "fix";
/** v3.82: one item of a claim proof (findings, verdicts, answers, fixes). */
export type ClaimProofItem =
  | { kind: "cmd"; command: string; exit: number; excerpt?: string }
  | { kind: "ref"; ref: string; excerpt?: string }
  | { kind: "metric"; name: string; before: number; after?: number }
  | { kind: "link"; url: string };
/** v3.78: `step` is "1".."999", "done:1".."done:999", "simplicity" or "qa" (v3.82 also "review", "fix", "answer:<question id>"). The hub cuts command to 500 and excerpt to its last 2000 characters (4000 for a ClaimProofKind). */
export interface JobProofInput { step: string; kind: JobProofKind; repo?: string | null; sha?: string | null; command?: string | null; exit_code?: number | null; excerpt?: string | null; link?: string | null }
export interface JobProof { id: string; job_id: string; step: string; kind: JobProofKind; repo: string | null; sha: string | null; command: string | null; exit_code: number | null; excerpt: string | null; link: string | null; actor: string; created_at: string }
/** flow v3 creates a draft (v3.1); a device may create only v3 jobs, in its own lane. */
/** v3.103: 0 devops and fast fixes, 1 fixes, 2 planned work (the default), 3 improvements. */
export type Priority = 0 | 1 | 2 | 3;
export interface JobInput { lane: Lane; /** v3.51: optional for flow v3 (the Qualifier picks it) */ repo?: string; path: string; title: string; prompt: string; idempotency_key: string; flow?: "v1" | "v3"; /** v3 only, owner/name, at most 5 */ related_repos?: string[]; /** v3 only (v3.25), default auto */ drive?: Drive; /** v3 only (v3.67): the agent the Qualifier must pick */ requested_agent?: Agent; /** v3.103, default 2 */ priority?: Priority }
/** v3.43: GET /changes, the hub's change stamp. */
export interface Changes { seq: number; changed: boolean }
export interface JobFilter { flag?: FlagKind; state?: JobState; /** v3.46: only jobs whose row, questions, flags or progress changed at or after this ISO time */ updated_since?: string; /** v3.19: leave out done, failed and dead jobs */ open?: "1"; /** v3.33: only the progress after this cursor, with progress_cursor */ progress_since?: number }
/** v3.15 compact list item: only the fields below. */
export interface JobSummary { id: string; lane: Lane; /** v3.51: null until the Qualifier picks it */ repo: string | null; title: string; state: JobState; pr_url: string | null; lease_expires_at: string | null; /** active flag kinds */ flags: FlagKind[]; open_questions: number; /** v3.32 */ estimate?: Estimate | null; /** v3.103: absent from an older hub */ priority?: Priority; /** v3.103: absent from an older hub */ board_id?: string }
export interface JobPageFilter extends JobFilter { /** 1 to 1000, default 100 */ limit?: number; /** next_cursor of the previous page */ cursor?: string; fields?: "summary" }
export interface JobPage<T> { jobs: T[]; next_cursor: string | null }
/** v3.95: one lane's closed jobs; a person must name the lane, a device reads its own. */
export interface ClosedJobFilter { lane?: Lane; /** ISO time with a zone; leaves out jobs without a closed_at */ since?: string; /** also cancelled jobs */ cancelled?: "1"; /** v3.99: a project id, a repo ("owner/name": its jobs outside projects) or "none" */ group?: string; /** v3.99: also the group's failed and dead jobs; needs group */ failed?: "1"; /** 1 to 200, default 100 */ limit?: number; /** next_cursor of the previous page */ cursor?: string }
export interface ClosedJob {
  id: string; lane: Lane; repo: string | null; related_repos: string[]; title: string; /** v3.99: failed and dead only with failed=1 */ state: "done" | "cancelled" | "failed" | "dead"; pr_url: string | null; pr_urls: string[];
  project_id: string | null; project_role: ProjectRole | null; auditor: string | null; agent: string | null; created_at: string;
  /** When the job was completed or cancelled, or stopped for good (failed, dead); null on an old job whose event is missing. */
  closed_at: string | null;
}
export interface QualifyInput { handoff: string; brief: string; agent: string; tier: Tier; mode: Mode; reasoning: string; /** v3.51: sets the main repo of a job created without one */ repo?: string; /** replaces the list set at create */ related_repos?: string[]; /** v3.32 */ estimate?: Estimate; /** v3.64 */ infra_estimate?: InfraEstimateInput; /** v3.101 */ after_merge?: string[] }
export interface JobProgressInput { text: string; issue_url?: string; pr_url?: string; step?: number; of?: number; session_ref?: string; branch?: string; pr_urls?: string[] }
/** The holder raises its job to critical; lowering is refused. */
export interface RaiseModeInput { mode: "critical"; reason: string }
export interface FlagInput { kind: FlagKind; reason: string }
export interface ReportInput { note: string; state?: "running" | "review"; /** v2 */ pr_url?: string; pr_urls?: string[] }
export interface CompleteInput { result: "done" | "failed"; pr_url?: string; pr_urls?: string[]; /** v3.98: the PRs the holder saw merged on GitHub */ merged_prs?: string[]; note?: string }
/** v3.102: ends a held local-builder job; note is the reason, question_id the approved NOT ACHIEVED: question. */
export interface NotAchievedInput { result: "not_achieved"; note: string; question_id: string }
/** v3.98: open_prs: the job's PRs still open on GitHub, at least one. */
export interface ReopenInput { reason: string; open_prs: string[] }
/** v3.101: replaces the job's after-merge items ([] clears them). */
export interface AfterMergeInput { items: string[]; reason: string }
/** v3.106: ends a merged job; items: exactly its open after-merge items; follow_up: the id of the job that takes them over. */
export interface CloseUnmetInput { items: string[]; reason: string; follow_up?: string }
/** v3.106: who ended a job without these after-merge items, when and why. */
export interface NotMet { items: string[]; reason: string; follow_up: string | null; by: string; at: string }
/** v3.98: a drop needs a reason. */
export type SettlePrInput = { url: string; state: "merged"; reason?: string } | { url: string; state: "dropped"; reason: string };

/** v3.41: PC metrics on a heartbeat; each optional. */
export interface HeartbeatMetrics { cpu_pct?: number; mem_pct?: number; swap_pct?: number; disk_free_gb?: number; load1?: number }
export type TimerName = "clean" | "watchdog" | "update" | "sweep";
/** v3.41: disk_free_gb may come in metrics instead; one of the two is required. */
export interface HeartbeatInput {
  running_jobs: number | string[];
  disk_free_gb?: number;
  metrics?: HeartbeatMetrics;
  /** unit name -> state, at most 50 */
  units?: Record<string, string>;
  /** last run of each timer, ISO time */
  timers?: Partial<Record<TimerName, string>>;
}
export interface Heartbeat { at: string; running_jobs: number | string[]; disk_free_gb: number | null }
export interface Device { id: string; name: string; lane: Lane; public_key: string; created_at: string; last_heartbeat: Heartbeat | null }
export interface DeviceInput { name: string; lane: Lane; public_key: string }

// ---- v3.12 Device commands (ops-controller docs/update.md calls it v3.11) ----
export interface UpdateRepo { name: string; path: string; before: string | null; after: string | null; result: "updated" | "current" | "skipped_dirty" | "skipped_branch" | "rolled_back" | "failed"; detail: string; /** v3.14: how to fix a skip */ fix?: string }
export interface UpdateStep { name: string; result: "ok" | "failed" | "skipped"; detail: string }
/** One update pass of a device. detail is cut to 500 characters and summary to 2000 by the hub. */
export interface UpdateResult {
  command_id: string | null; trigger: "manual" | "timer" | "command" | "merge"; /** v3.14: the merged job (trigger merge) */ job_id?: string; device: string; status: "ok" | "partial" | "failed" | "skipped";
  started_at: string; finished_at: string; repos: UpdateRepo[]; steps: UpdateStep[]; summary: string;
}
/** v3.42: `sweep` asks the device to run its lane sweep and report it with POST /admin/sweeps. v3.66: `connections` asks it to re-test its connections and report them with POST /connections. */
export type CommandKind = "update" | "sweep" | "connections";
export interface Command {
  id: string; kind: CommandKind; device_id: string; /** in person lists */ device_name?: string; state: "pending" | "running" | "done";
  created_at: string; created_by: string; started_at: string | null; finished_at: string | null; /** null until done, and when timed out after 6 h; v3.42: a sweep's report */ result: UpdateResult | SweepReport | null;
  /** v3.56: why it was created; null on commands from before v3.56 */ reason?: "scheduled" | "early" | "manual" | null;
}
/** v3.13: `{lane}` targets every device of that lane. */
export interface CommandInput { kind: CommandKind; devices: "all" | { lane: Lane } | string[] }
/** A timer or manual run reported with POST /d/v1/updates (latest 10 per device). */
export interface DeviceUpdate { id: number; device_id: string; device_name: string; received_at: string; result: UpdateResult }

export interface HubEvent { id: number; at: string; actor: string; type: string; subject_id: string; data: Record<string, unknown> }

// ---- Shared contract v2 ----
export type ProgressAnswer = "done" | "partly" | "not_started";
export interface ProgressInput { answer: ProgressAnswer; minutes_left?: number }

export interface QuickItem { type: "block" | "task"; id: string; title: string; start_at?: string; end_at?: string; due_at?: string | null }
export interface QuickAnswer { text: string; items: QuickItem[] }
export interface IntakeSource { source: TaskSource; last_seen_at: string }

export type PushPlatform = "android" | "ios" | "web";
export interface PushRegisterInput { token: string; platform: PushPlatform; name?: string }
export interface PushToken { id: string; platform: PushPlatform; name: string | null; created_at: string }

export interface Settings {
  timezone: string;
  summary_time: string;
  checkin_time: string;
  quiet_hours: { start: string; end: string };
  warn_due_within_hours: number;
  intake_stale_hours: number;
  heartbeat_stale_min: number;
  replan_url: string | null;
  email_to: string | null;
  /** v3.11: a personal-lane device may answer owner questions on personal jobs (default false; since v3.17 it only matters for HELPMEE questions). Not shown to a work device (v3.13). */
  device_answer_personal: boolean;
  /** v3.11: a personal-lane device may approve or reject the personal jobs it created (default false). Not shown to a work device (v3.13). */
  device_self_approve: boolean;
  /** v3.13: a work-lane device may answer owner questions on work jobs (default false; since v3.17 it only matters for HELPMEE questions). Not shown to a personal device. */
  device_answer_work?: boolean;
  /** v3.13: a work-lane device may approve or reject the work jobs it created (default false). Not shown to a personal device. */
  device_self_approve_work?: boolean;
  /** v3.27: the share (0..100 %, default 50) of the account's weekly Claude usage that counted project jobs (plan and section) may use. */
  project_usage_cap_pct?: number;
  /** v3.31: the work lane's project usage cap (0..100 %, default 50); `project_usage_cap_pct` is the personal lane's. */
  project_usage_cap_pct_work?: number;
  /** v3.38: a hub-lane device may answer owner questions on hub jobs (default false). Shown only to a hub device and a person. */
  device_answer_hub?: boolean;
  /** v3.38: a hub-lane device may approve or reject the hub jobs it created (default false). Shown only to a hub device and a person. */
  device_self_approve_hub?: boolean;
  /** v3.38: the hub lane's project usage cap (0..100 %, default 50). */
  project_usage_cap_pct_hub?: number;
  /** v3.45: the D1 rows the hub may read per UTC day (default 500000000). */
  d1_daily_read_limit?: number;
  /** v3.45: the share (50..100 %, default 80) of the daily read limit at which the hub pauses its non-essential loops. */
  d1_guard_pct?: number;
  /** v3.97: Taskmaster runs per lane and UTC day (0..200, default 24); 0 turns it off. */
  taskmaster_daily?: number;
}

/** v3.38: GET and PATCH /settings/hub-repos (person only): the repos hub-lane work may use. */
export interface HubRepos { repos: string[] }

export type UsageStateValue = "ok" | "near_limit";
export interface UsageInput { state: UsageStateValue; ttl_min?: number; lane?: Lane; hit?: boolean }
export interface UsageState { lane: Lane; state: UsageStateValue; set_at: string; expires_at: string | null }

// ---- v3.18: usage windows, agent runs (counts only) and the PR record ----

export type UsageWindowName = "five_hour" | "seven_day";
/** pct is 0..1000 (it can pass 100); resets_at is Unix seconds. */
export interface UsageWindow { pct: number | null; resets_at: number | null; status: string | null }
export type UsageWindows = Partial<Record<UsageWindowName, UsageWindow>>;
export interface UsageWindowsInput { windows: UsageWindows; source: "stream" | "statusline"; observed_at: string }
export interface DeviceUsage { device_id: string; device_name: string; lane: Lane; windows: UsageWindows; source: "stream" | "statusline"; observed_at: string; updated_at: string }

/** v3.41 adds qa, planner, scribe, auditor and qol; v3.97 taskmaster. */
export type RunRole = "qualifier" | "builder" | "steven" | "devops" | "console" | "qa" | "planner" | "scribe" | "auditor" | "qol" | "taskmaster";
export type RunOutcome = "done" | "error" | "killed" | "unknown";
/** One agent run. Only these keys are accepted: never a prompt, result text, transcript or path. */
export interface RunInput {
  run_key: string;
  role: RunRole;
  /** v3.41: the agent that ran, e.g. `ops-builder`, `qol:scholarships`; a later post without it keeps it */
  agent?: string | null;
  job_id?: string | null;
  started_at: string;
  ended_at?: string | null;
  outcome?: RunOutcome | null;
  model?: string | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  /** Cost-equivalent in USD (not billed). */
  cost_usd?: number;
  num_turns?: number;
  duration_ms?: number;
}
export interface AgentRun {
  id: number;
  device_id: string;
  device_name: string;
  lane: Lane;
  run_key: string;
  role: RunRole;
  /** v3.41 */
  agent?: string | null;
  job_id: string | null;
  job_title: string | null;
  repo: string | null;
  started_at: string;
  ended_at: string | null;
  /** An open run whose device went quiet (10 min) reads as unknown. */
  outcome: RunOutcome | null;
  running: boolean;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  num_turns: number | null;
  duration_ms: number | null;
  updated_at: string;
}
/** v3.41: POST /feeds/health body and row. */
export interface FeedHealthInput { feed: string; last_success_at?: string | null; last_error_at?: string | null; last_error?: string | null; items?: number | null }
export interface FeedHealth { device_id: string; feed: string; last_success_at: string | null; last_error_at: string | null; last_error: string | null; items: number | null; updated_at: string }
export type UsageBy = "agent" | "role" | "lane" | "repo" | "model" | "project";
export type UsageRange = "1d" | "7d" | "30d" | "1y";
export interface UsageSums { runs: number; failures: number; tokens: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number; num_turns: number; duration_ms: number }
/** v3.41: GET /admin/usage. A key of none ('') reads as null. */
export interface AdminUsage {
  by: UsageBy;
  range: UsageRange;
  since_day: string;
  totals: UsageSums;
  rows: (UsageSums & { key: string | null })[];
  days: { day: string; key: string | null; runs: number; tokens: number; cost_usd: number; failures: number }[];
  /** v3.45: today's (UTC) D1 rows read and written against the guard; absent before v3.45. */
  d1?: { day: string; rows_read: number; rows_written: number; limit: number; guard_pct: number; paused: boolean };
}
export interface MetricsSample { cpu_pct: number | null; mem_pct: number | null; swap_pct: number | null; disk_free_gb: number | null; load1: number | null }
/** v3.41: GET /admin/health. */
export interface AdminHealth {
  at: string;
  cron: { last_run_at: string | null };
  devices: {
    id: string; name: string; lane: Lane; last_heartbeat_at: string | null;
    metrics: MetricsSample | null;
    units: Record<string, string> | null;
    timers: Record<TimerName, string | null> | null;
    /** v3.55: one point per hour (`at` the hour start): averages, min of disk_free_gb; last 7 days, oldest first. */
    metrics_history: (MetricsSample & { at: string })[];
  }[];
  outbox: { pending: number; oldest_at: string | null };
  feeds: (FeedHealth & { device_name: string })[];
  ci: { repo: string; workflow: string; conclusion: string | null; run_url: string | null; updated_at: string; red: boolean }[];
  auditors: { agent: string | null; last_run_at: string; last_outcome: RunOutcome | null }[];
}
export interface RunFilter {
  lane?: Lane; since?: string; running?: boolean; limit?: number;
  /** v3.72: only this agent's runs (an agent name like `agent-maker`). */
  agent?: string;
}
export interface RunTotals { runs: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number; num_turns: number }
export interface RunSummary {
  lane: Lane | null;
  /** null when the window was given as `since` (v3.31) */
  days: 1 | 7 | null;
  since: string;
  totals: RunTotals;
  /** v3.31: runs of project `plan` and `section` jobs (the usage counted toward the project cap) */
  projects: RunTotals;
  by_role: (RunTotals & { role: RunRole })[];
  by_job: (RunTotals & { job_id: string; title: string | null; repo: string | null })[];
  by_repo: (RunTotals & { repo: string })[];
}
export type PrState = "open" | "merged" | "closed";
export interface JobPr {
  url: string;
  job_id: string;
  job_title: string | null;
  /** The job's state, for repos without the webhook (their rows stay open). */
  job_state: string | null;
  repo: string;
  lane: Lane;
  opened_at: string;
  merged_at: string | null;
  closed_at: string | null;
  state: PrState;
}
/** v3.98: a PR of a done job that neither merged nor was dropped. */
export interface UnfinishedPr extends Omit<JobPr, "job_state" | "merged_at" | "closed_at"> { job_done_at: string }

export interface BlockInput { id: string; start_at: string; end_at: string; title: string; task_ids: string[]; job_id: string | null }
export interface Block extends BlockInput { lane: Lane; checked_at: string | null }
export interface CalendarEvent { start_at: string; end_at: string; title: string }
export interface ScheduleInput { from: string; to: string; blocks: BlockInput[]; events: CalendarEvent[] }
export interface ScheduleSynced { blocks: number; events: number; synced_at: string }
export interface Schedule { blocks: Block[]; events: CalendarEvent[]; synced_at: string | null }

export type ProposalKind = "add" | "move" | "delete" | "other";
export type ProposalState = "pending" | "approved" | "rejected";
/** lane: person callers only (default personal); a device's proposal is in its own lane (v3.13). */
export interface ProposalInput { kind: ProposalKind; title: string; detail?: Record<string, unknown>; lane?: Lane }
export interface Proposal {
  id: string; /** v3.13 */ lane: Lane; kind: ProposalKind; title: string; detail: Record<string, unknown>; state: ProposalState;
  created_at: string; created_by: string; decided_at: string | null; decided_by: string | null;
}

export type NotificationKind = "summary" | "progress" | "checkin" | "warning" | "proposal" | "offline" | "dead" | "console" | "helpmee";
export interface NotificationAction { label: string; url: string }
export interface NotificationItem { task_id: string; title: string; actions: NotificationAction[] }
export interface HubNotification {
  id: string; kind: NotificationKind; dedupe_key: string; title: string; body: string;
  actions: NotificationAction[]; items: NotificationItem[];
  state: "queued" | "held" | "sent" | "failed"; hold_until: string | null;
  created_at: string; sent_at: string | null; last_error: string | null;
  /** v3.88: the website path a tap opens (console and helpmee), else null */
  link: string | null;
}

export type MessageRole = "user" | "assistant" | "tool";
export interface MessageInput { role: MessageRole; text: string; data?: Record<string, unknown> }
export interface ConversationMessage { id: string; conversation_id: string; role: MessageRole; text: string; data: Record<string, unknown>; at: string }

// ---- v3.16 lane console ----
export type ConsoleState = "idle" | "queued" | "running" | "stopping" | "error";
export type ConsoleRole = "owner" | "console" | "event" | "system";
export type ConsoleKind = "text" | "tool" | "status" | "error" | "event";
export type TurnKind = "owner" | "event";
export interface Console {
  lane: Lane; terminal: number; name: string; state: ConsoleState;
  /** v3.76: the project of a project console; null on a lane terminal; absent from an older hub. */
  project_id?: string | null; session_id: string | null; reset_at: string | null; status: string | null; last_seq: number;
  pending: { owner: boolean; events: number };
  turn: { id: string; kind: TurnKind; device_id: string; claimed_at: string; expires_at: string } | null;
}
export interface ConsoleMessage { seq: number; lane: Lane; terminal: number; role: ConsoleRole; kind: ConsoleKind; body: Record<string, unknown>; created_at: string }
/** v3.92: the Concierge's console, which belongs to no lane. */
export type ConciergeConsole = Omit<Console, "lane"> & { lane: "concierge" };
export type ConciergeMessage = Omit<ConsoleMessage, "lane"> & { lane: "concierge" };
/** v3.22: an archived console session, its message range and carry-over note. */
export interface ConsoleArchive { id: string; lane: Lane; terminal: number; session_id: string; reason: "idle" | "context" | "owner"; note: string | null; from_seq: number; to_seq: number; created_at: string }
export interface ConsoleArchiveInput { session_id: string; reason: "idle" | "context"; note?: string }
export interface ConsoleMessagesQuery { terminal?: number; after?: number; before?: number; limit?: number }
export interface ConsolePendingTerminal { state: ConsoleState; turn: TurnKind | null; stop: boolean; turn_id: string | null; holder: string | null }
/** The top-level fields are terminal 1's; v3.59 `terminals` lists every open terminal. */
/** v3.76: a busy project console (owner waiting or a turn held) is listed too, with its `project_id` (null on lane terminals). */
export interface ConsolePending extends ConsolePendingTerminal { terminals: (ConsolePendingTerminal & { terminal: number; project_id?: string | null })[];
  /** v3.92: the concierge console's terminals; hub-lane devices only. */
  concierge?: (ConsolePendingTerminal & { terminal: number; project_id?: string | null })[];
}
export interface ConsoleClaim {
  turn_id: string; terminal: number; token: string; expires_at: string; kind: TurnKind; session_id: string | null; messages: ConsoleMessage[];
  /** v3.76: the project of a project console (null on lane terminals); absent from an older hub. */
  project_id?: string | null; project_title?: string | null;
}
/** A device's message for the console; `id` makes a retried batch safe (deduped within the turn). */
export interface ConsoleMessageInput { kind: "text" | "tool" | "status" | "error"; body: Record<string, unknown>; role?: "console" | "system"; id?: string }
export interface ConsoleAppendResult { last_seq: number; state: ConsoleState; stop: boolean }
export interface ConsoleStateInput { session_id?: string | null; status?: string | null }
export interface ConsoleFinishInput { outcome: "done" | "error" | "stopped"; session_id?: string | null; detail?: string | null }

/** v3.76: GET /console/project: the project console turn's project, its last 50 changes and its schedules. */
export interface ConsoleProject extends Project { schedules: Record<string, unknown>[] }

// v3.27 projects
export type ProjectState = "planning" | "active" | "paused" | "done" | "archived";
/** Derived from the section's job at read time; never stored. */
export type SectionState = "done" | "failed" | "active" | "ready" | "blocked" | "skipped";
export type ProjectChangeKind = "doc" | "plan" | "section" | "job" | "scope" | "note";
/** v3.76: a coding project is planned in sections; a workspace has no repos and no plan, and opens active with its console. */
export type ProjectKind = "coding" | "workspace";
/** v3.103: a managed project starts only with a goal; a classic one works as before. */
export type ProjectMode = "classic" | "managed";
/** v3.118: `not_enough_data` replaces a pass while a sample is too small. */
export type ReadinessState = "pass" | "fail" | "not_enough_data";
/** v3.118: one side of the cost comparison. `jobs` are those with a reported cost, `without_cost` those left out; `cost_per_job` is null without a done job. */
export interface ReadinessCost { cost_usd: number; done_jobs: number; jobs: number; without_cost: number; cost_per_job: number | null }
/** v3.118: the counting rules are in docs/contract.md. */
export type ReadinessCondition =
  | { key: "finished_work"; state: ReadinessState; projects: { id: string; title: string }[] }
  | { key: "settled_by_pm"; state: ReadinessState; settled: number; ended: number; open: number; /** 0 to 1, null without an ended case */ share: number | null; /** closed jobs looked at */ jobs: number }
  | { key: "cost_per_job"; state: ReadinessState; managed: ReadinessCost; classic: ReadinessCost }
  | { key: "fast_fixes"; state: ReadinessState; open: number; merged: number; closed: number; undone: number; dropped: number };
/** v3.118: GET and PUT /managed-mode. `ready` only when all four conditions pass; `done_jobs` counts the done jobs of all managed projects. */
export interface ManagedMode {
  default_mode: ProjectMode; ready: boolean; done_jobs: number;
  targets: { projects: number; done_jobs: number; settled_share: number; ended_cases: number; cost_jobs: number; cost_days: number; sample_jobs: number };
  conditions: ReadinessCondition[];
}
/** v3.108: the actions a managed project's manager takes; a key missing from a list has its default. */
export type LimitKey = "money" | "delete_data" | "secrets" | "publish" | "goal" | "other_lane" | "answer" | "approve" | "priority" | "retry" | "restart" | "new_job" | "sections" | "doc" | "search_limit" | "clear_flag";
/** v3.108: `ask` makes the action wait for the owner; `notes` are rules code cannot check. */
export interface ProjectLimitsList { rules: Partial<Record<LimitKey, "allow" | "ask">>; notes: string[] }
/** v3.103: at least one. A device sets only `goal` and `limits`, while the project is planning; a person sets `mode` while planning and `goal` at any time, except that only the owner changes the goal of a started managed project (v3.113). `limits` (v3.108, managed projects): at least one part, at most 10 notes of 1 to 200 characters. The owner's becomes the limits; a device's is a draft, only while planning. */
export interface ProjectPatch { /** 1 to 4000 characters */ goal?: string; mode?: ProjectMode; limits?: Partial<ProjectLimitsList> }
/** Every project starts in PLAN drive; only a person changes it (setProjectDrive). v3.76: `kind` defaults to coding; a workspace takes no repos. */
export interface ProjectInput { lane: Lane; kind?: ProjectKind; title: string; proposal: string; /** 0 to 10 owner/name, the first is the planning job's repo; v3.58: optional, none leaves the repo to the Qualifier */ repos?: string[]; idempotency_key: string; /** v3.103; without it the owner's default mode (v3.118), classic until the owner changes it; a workspace is always classic */ mode?: ProjectMode; /** v3.103: 1 to 4000 characters */ goal?: string }
/** v3.65: POST /queue/:id/project; `idempotency_key` must be `hub-improver:<job id>`, repos inside hub_repos. */
export type ProposeProjectInput = Omit<ProjectInput, "lane" | "mode" | "goal">;
export interface ProjectSectionInput { /** 1 to 40 of a-z, 0-9 and - */ key: string; title: string; /** becomes the section job's prompt */ summary: string; repo: string; related_repos?: string[]; /** keys of sections this one waits for */ depends_on?: string[] }
export interface ProjectDocInput { doc: string; /** the doc_version the writer read; another one is 409 version_conflict */ base_version: number; note?: string }
export interface ProjectJobInput { title: string; prompt: string; /** default: the project's first repo; none when the project has none (v3.58: the Qualifier picks it) */ repo?: string; related_repos?: string[]; /** default: the project's drive */ drive?: Drive; idempotency_key: string; /** v3.103, default 2 */ priority?: Priority }
export interface ProjectChangeInput { kind: "note" | "scope" | "job"; text: string; job_id?: string; section_key?: string }
/** cost_usd is the sum in USD of what the runs reported. */
export interface ProjectUsage { runs: number; /** v3.120: ended runs that reported no cost. Absent from an older hub. */ runs_without_cost?: number; cost_usd: number; input_tokens: number; output_tokens: number }
export interface ProjectSection {
  key: string; position: number; title: string; summary: string; repo: string; related_repos: string[]; depends_on: string[];
  tries: number; skipped_at: string | null; created_at: string; updated_at: string; state: SectionState;
  /** v3.39: set while the section is marked to start together with others; cleared when its job is made. Absent from an older hub. */
  start_requested_at?: string | null;
  job: { id: string; state: JobState; title: string; pr_url: string | null; pr_urls: string[] } | null;
}
export interface ProjectChange { seq: number; kind: ProjectChangeKind; section_key: string | null; job_id: string | null; text: string; actor: string; created_at: string }
export interface Project {
  id: string; lane: Lane; /** v3.76; absent from an older hub (coding) */ kind?: ProjectKind; title: string; proposal: string; doc: string; doc_version: number; drive: Drive; state: ProjectState; repos: string[];
  idempotency_key: string; created_by: string; created_at: string; updated_at: string;
  /** v3.77: set when every section of an AUTO project is done or skipped; the project waits for the manager's finish. Absent from an older hub. */
  verify_requested_at?: string | null;
  /** v3.77: when the manager's finish moved the project to done. Absent from an older hub. */
  verified_at?: string | null;
  /** v3.87: the owner's own label, separate from `state` (absent from an older hub). */
  label?: string | null;
  /** v3.103: absent from an older hub (classic). */
  mode?: ProjectMode;
  /** v3.103: absent from an older hub. */
  goal?: string | null;
  /** v3.108: the list the owner approved, null when only the defaults apply. Absent from an older hub. */
  limits?: (ProjectLimitsList & { version: number }) | null;
  /** v3.108: the planner's proposal; the owner's start approves it. Absent from an older hub. */
  limits_draft?: ProjectLimitsList | null;
  sections: ProjectSection[];
  /** v3.32: the planning job's estimate, which stands for the whole project. */
  estimate?: Estimate | null;
  /** Every job of the project, oldest first. */
  jobs: (JobSummary & { project_role: ProjectRole; /** v3.68 */ last_activity_at?: string | null; /** v3.74: the section the job was made for, null for plan and change jobs. Absent from an older hub. */ section_key?: string | null; /** v3.77: the hub's auto-retries of the job (AUTO). Absent from an older hub. */ auto_retries?: number })[];
  /** The last 500 changes, oldest first. */
  changes: ProjectChange[];
  /** v3.115: the ones not ended, then the newest 20 ended; [] in a classic project. Absent from an older hub. */
  fast_fixes?: FastFix[];
  /** Agent runs of plan and section jobs (counted toward project_usage_cap_pct). */
  usage: ProjectUsage;
  /** Agent runs of change jobs (shown, never counted). */
  usage_manual: ProjectUsage;
  /** v3.120: earlier runs were deleted before the hub kept their numbers, so the real totals are higher. Absent from an older hub. */
  usage_incomplete?: boolean;
}
/** v3.115: `merged` waits for the permanent PR; `dropped`: the fast PR was closed unmerged. */
export type FastFixState = "open" | "merged" | "closed" | "undone" | "dropped";
/** v3.115: a small fix DevOps merged on green in a managed project, the PR that makes it permanent and any undo. */
export interface FastFix {
  id: string; project_id: string; job_id: string; lane: Lane; repo: string; reason: string;
  fast_pr: string; /** The only head the listener merges. */ fast_sha: string;
  permanent_pr: string | null; /** Null when the PR belongs to a normal job, which merges it. */ permanent_sha: string | null;
  undo_pr: string | null; undo_sha: string | null; undo_reason: string | null;
  state: FastFixState; starter: "devops" | "pm"; /** The caller, device:<id>. */ started_by: string;
  created_at: string; updated_at: string; merged_at: string | null; permanent_at: string | null; undo_at: string | null; /** closed, undone or dropped */ ended_at: string | null;
}
export type FastFixInput = Pick<FastFix, "job_id" | "repo" | "reason" | "fast_pr" | "fast_sha" | "starter">;
/** v3.115: one step per call. A permanent PR without a sha is a normal job's. */
export type FastFixStep =
  | { state: FastFixState }
  | { fast_sha: string }
  | { permanent_pr: string; permanent_sha?: string }
  | { undo_pr: string; undo_sha: string; undo_reason: string };
/** v3.104: a project's board, or one of the standing ones (mode, goal and state are null). */
export interface BoardInfo { id: string; lane: Lane; kind: "project" | "standing"; name: string; mode: ProjectMode | null; goal: string | null; state: ProjectState | null }
/** v3.104: state_since is when the job entered its state. */
export interface BoardJob extends JobSummary { priority: Priority; board_id: string; created_at: string; state_since: string; pr_urls: string[]; project_role: ProjectRole | null; /** v3.119: as on Job; absent from an older hub */ scheduled?: JobSchedule | null }
/** v3.104: jobs by state; a state without jobs is absent. Closed ones: the newest 20 done, and the newest 20 failed, dead or cancelled. */
export interface Board { board: BoardInfo; jobs: Partial<Record<JobState, BoardJob[]>>; /** v3.109: the newest 20, newest first; absent from an older hub */ log?: BoardEntry[]; /** v3.115: as on Project; absent from an older hub */ fast_fixes?: FastFix[] }
/** v3.109: what a standing board's manager logged, or the owner's message to the manager of any board (read_at: when its run took it). */
export interface BoardEntry { seq: number; board_id: string; kind: "log" | "message"; job_id: string | null; text: string; actor: string; created_at: string; read_at: string | null }
/** v3.113: an owner message (reply_to null) or the manager's reply (kind "log") to one. The owner saves a proposal with patchProject; the hub never applies it. */
export interface BoardChatEntry extends BoardEntry { reply_to: number | null; proposal: { goal?: string; limits?: ProjectLimitsList } | null }
/** v3.113: message_seq is the owner message the item comes from; null: the manager's own note. */
export interface BoardMemoryItem { id: number; kind: "decision" | "preference" | "open"; text: string; message_seq: number | null; actor: string; created_at: string }
/** v3.113: messages: the newest 30, oldest first; memory: at most 30; results: the manager's newest 20 log entries, newest first. */
export interface BoardChat { board: BoardInfo; messages: BoardChatEntry[]; memory: BoardMemoryItem[]; results: Pick<BoardEntry, "seq" | "job_id" | "text" | "actor" | "created_at">[] }
/** v3.122: `before` is a log's `older`, `after` its `newest`; at most one of them. */
export type PmLogCursor = { before?: string; after?: never } | { after?: string; before?: never };
/** v3.122: one line of a manager's log. A step (source event) has step, event and kind; the other sources have an actor. */
export interface PmLogEntry {
  seq: number; board_id: string; /** Only in the lane log */ board_name?: string; at: string;
  source: "event" | "action" | "message" | "reply"; job_id: string | null; text: string; actor: string | null;
  step: "queued" | "started" | "ended" | "dropped" | null; event: string | null; kind: string | null; run_key: string | null;
  /** Of an ended run: done, failed, stopped (it is tried again) or unknown. Of a dropped event: why no run took it. */
  outcome: "done" | "failed" | "stopped" | "unknown" | "gone" | "returned" | "capped" | "not_started" | null;
  started_at: string | null; /** Of an ended run: whether the manager logged an action or a reply while it ran */ acted: boolean | null;
  read_at: string | null; reply_to: number | null; proposal: BoardChatEntry["proposal"];
}
/** v3.122: facts only, null when not recorded; the reader works out the health from them. */
export interface PmHealth {
  state: {
    running: { event: string; kind: string; line: string; job_id: string | null; since: string } | null;
    waiting: { count: number; /** The oldest event */ kind: string; line: string; since: string | null } | null;
    /** Runs on runs_day (UTC); on a later day the count is 0. */ runs: number; runs_day: string | null; limit: number;
    hold: "login" | "usage" | "blocked" | "retry" | null;
  } | null;
  reported_at: string | null; /** The last contact of the PC that reported */ device_seen_at: string | null;
  last_run: { started_at: string | null; ended_at: string | null; outcome: PmLogEntry["outcome"] } | null;
}
interface PmLogPage { /** Newest first */ entries: PmLogEntry[]; older: string | null; newest: string }
export interface BoardPmLog extends PmLogPage { board: BoardInfo; health: PmHealth }
export interface LanePmLog extends PmLogPage { lane: Lane; boards: { id: string; name: string; kind: "project" | "standing"; health: PmHealth }[] }
/** v3.104 */
export interface BoardOverview extends BoardInfo {
  /** A project counts every job but its plan jobs, and its sections; a standing board's done is the last 7 days. */
  progress: { open: number; running: number; done: number; total: number; sections?: { done: number; total: number } & /** v3.121; absent from an older hub */ Partial<Record<SectionState, number>> };
  /** v3.121: as on ProjectSummary; null on a standing board. Absent from an older hub. */
  drive?: Drive | null; updated_at?: string | null; verify_requested_at?: string | null;
  /** items: the oldest 10 */
  needs_owner: { questions: number; helpmee: number; approvals: number; items: { job_id: string; title: string; kind: "question" | "helpmee" | "approval" }[] };
  /** The latest change of the project, or (v3.109) log entry of the standing board, that starts with "manager:". */
  pm: { at: string; actor: string; text: string } | null;
}
export interface ProjectSummary {
  id: string; lane: Lane; /** v3.76; absent from an older hub (coding) */ kind?: ProjectKind; title: string; state: ProjectState; drive: Drive; doc_version: number; updated_at: string;
  /** v3.77: set when every section of an AUTO project is done or skipped; the project waits for the manager's finish. Absent from an older hub. */
  verify_requested_at?: string | null;
  /** v3.77: when the manager's finish moved the project to done. Absent from an older hub. */
  verified_at?: string | null;
  sections: { total: number } & Record<SectionState, number>;
  /** v3.87: the owner's own label, separate from `state` (absent from an older hub). */
  label?: string | null;
  /** v3.103: absent from an older hub (classic). */
  mode?: ProjectMode;
  /** v3.103: absent from an older hub. */
  goal?: string | null;
  /** v3.34: the seq of the project's last change log entry (0 when none); a poller refetches the project only when it grows. */
  change_seq: number;
  /** v3.37: the latest planning job's estimate (absent from an older hub). */
  estimate?: Estimate | null;
  /** v3.37: open jobs (not plan, done, dead or cancelled) and the sum of the min/max minutes of those that have a range. */
  remaining?: { open_jobs: number; sized_jobs: number; min_minutes: number; max_minutes: number };
  /** v3.90: every non-plan job (section and change jobs) and how many of them are done (absent from an older hub). */
  jobs?: { total: number; done: number };
}

/** v3.42: the claim stages of POST /queue/claim (`audit`: an approved audit job, hub-lane devices). */
export type ClaimStage = "qualifying" | "approved" | "audit";
export type AuditorKey = "agent-audit" | "agent-improver" | "hub-audit" | "hub-improver" | "lane-sweep";
export type Cadence = "hourly" | "daily" | "weekly" | "monthly";
/** v3.54: why an auditor cannot start: a run_now 409 detail starts with `<reason>:`. */
export type AuditorBlockedReason = "kill_switch" | "disabled" | "selftest_failed" | "job_open";
/** v3.42: one auditor of GET /admin/auditors. */
export interface Auditor {
  key: AuditorKey; enabled: boolean; cadence: Cadence; targets: unknown; last_run_at: string | null; next_run_at: string | null; current_target: string | null;
  /** the auditor's job not done, dead or failed */ running_job_id: string | null;
  /** v3.49: that job is a test run */ running_test: boolean;
  /** v3.54: why the minute loop last skipped this due auditor; null once it runs or run_now is accepted */
  last_skip_reason: AuditorBlockedReason | null; last_skip_at: string | null;
  selftest: { state: "passed" | "failed" | null; at: string | null; details: Record<string, unknown> | null };
  stats: {
    fix_jobs_started: number; fix_jobs_merged: number; cost_usd: number; fix_cost_usd: number; findings_open: number;
    /** v3.56: lane-sweep only (null for the others, and with no real sweep in the period) */ sweep?: SweepStats | null;
  };
}
/** v3.56: lane-sweep's real (non-dry) sweeps of the last period_days; mem and swap from the latest one. Old reports without a trigger count only in runs. */
export interface SweepStats {
  last_run_at: string; runs: number; scheduled: number; early: number; manual: number; freed_count: number; freed_mb: number;
  mem_before: number | null; mem_after: number | null; swap_before: number | null; swap_after: number | null; period_days: number;
}
export interface AuditorsResponse { kill_switch: boolean; auditors: Auditor[] }
export interface AuditorPatch { enabled?: boolean; cadence?: Cadence; run_now?: true }
export interface SelftestInput { passed: boolean; details?: Record<string, unknown> }
export type FindingMetricName = "cost_usd" | "num_turns" | "duration_ms" | "tokens" | "failure_rate";
export interface FindingMetric { name: FindingMetricName; agent?: string; repo?: string; role?: string }
export interface FindingInput { auditor: AuditorKey; target: string; kind: string; fingerprint: string; summary: string; metric?: FindingMetric | null; baseline?: number | null; /** v3.82: required, 1 to 10 items, at most 4000 characters */ proof: ClaimProofItem[] }
export interface Finding {
  id: string; auditor: AuditorKey; target: string; kind: string; fingerprint: string; summary: string; metric: FindingMetric | null; baseline: number | null;
  state: "open" | "fixing" | "fixed" | "closed"; fix_job_id: string | null; revert_of: string | null;
  after_fix: "improved" | "no_change" | "worse" | null; after_fix_value: number | null; after_fix_note: "insufficient_runs" | null; after_fix_at: string | null;
  created_by: string; created_at: string; updated_at: string;
  /** v3.82: null for a finding stored before proofs were required (unproven) */
  proof?: ClaimProofItem[] | null;
}
export interface FindingNote { id: number; finding_id: string; text: string; actor: string; created_at: string }
export interface TargetNote { id: number; auditor: AuditorKey; target: string; text: string; actor: string; created_at: string }
/** v3.42: GET /admin/findings (newest first, at most 200 of each). */
export interface FindingsResponse {
  findings: (Finding & { notes: FindingNote[]; fix_job: { id: string; state: JobState; pr_url: string | null; pr_urls: string[] } | null })[];
  target_notes: TargetNote[];
}
/** v3.42: POST /admin/findings/:id/fix. */
export interface FixRequest {
  repo: string; related_repos?: string[]; title: string; prompt: string; handoff: string; brief?: string;
  agent: Agent; tier: "opus" | "sonnet"; mode?: "light" | "critical"; dry_run?: boolean;
  /** v3.61: "owner": the job waits in awaiting_approval, PLAN drive, for the owner */ approval?: "owner";
}
/** v3.42: a sweep report (POST /admin/sweeps returns it, GET /admin/sweeps lists them). */
export interface SweepReport {
  id: number; device_id: string; command_id: string | null; dry_run: boolean; freed_count: number | null; freed_mb: number | null;
  mem_before: number | null; mem_after: number | null; swap_before: number | null; swap_after: number | null; details: Record<string, unknown> | null; created_at: string;
  /** v3.56: the reason of the sweep command it reports; null without one or from before v3.56 */ trigger?: "scheduled" | "early" | "manual" | null;
}
export interface SweepReportInput {
  command_id?: string | null; dry_run: boolean; freed_count?: number; freed_mb?: number; mem_before?: number; mem_after?: number; swap_before?: number; swap_after?: number;
  details?: Record<string, unknown>; /** a person only: the device swept */ device_id?: string;
}

/** v3.66: one login or OAuth connection of a device, as the device reports it. Never a token. */
export type ConnectionKind = "claude_login" | "claude_ai_connector" | "mcp_server" | "github" | "personal_agent" | /** v3.110: a credential the device itself keeps */ "device_credential";
/** v3.71: who reported the row; a report replaces only its own source's rows. */
export type ConnectionSource = "opsctl" | "ops-pc";
export type ConnectionState = "connected" | "expiring" | "expired" | "failing" | "unknown";
/** last_error is scrubbed of token-like text and cut to 300 characters by the device and again by the hub. */
export interface ConnectionInput { name: string; kind: ConnectionKind; state: ConnectionState; detail?: string | null; /** v3.71: who it is signed in as */ account?: string | null; last_error?: string | null; checked_at: string }
/** The owner's fix step. */
export interface ConnectionFix { text: string; owner_only: true; url?: string }
export interface Connection {
  device_id: string; device_name: string; lane: Lane; name: string; kind: ConnectionKind; state: ConnectionState; detail: string | null;
  account: string | null; source: ConnectionSource; last_error: string | null; checked_at: string; /** when the state last changed */ changed_at: string; fix: ConnectionFix;
}
/** v3.66: devices that got a re-test command, and those skipped (busy: another command is active; never reported: an opsctl without connections). */
export interface ConnectionTestResult { queued: string[]; skipped: { device: string; reason: "busy" | "never reported" | "personal agents: run ops-pc connections --report" }[] }

/** v3.105: a Claude Code sign-in of one device, started on the site. `url` is set while state is `open`. Never a token. */
export interface ClaudeLogin {
  id: string; device_id: string; device_name: string; /** v3.107: the MCP server it signs in to; null for Claude */ connection: string | null; state: "waiting" | "open" | "checking" | "done";
  url: string | null; created_at: string; result: { ok: boolean; note: string } | null;
}

/** v3.110: a credential the owner gives one device. `public_key` is set while state is `open`: seal the value to it (`@ops-hub/client/seal`). */
export interface CredentialRequest {
  id: string; device_id: string; device_name: string; /** the connection it is for; null once a newer request replaced this one */ name: string | null; state: "waiting" | "open" | "checking" | "done";
  public_key: string | null; created_at: string; result: { ok: boolean; note: string } | null;
}

/** v3.110: a job's request to move its own branch of one repo back from `tip` to `target`; `commits` would go. `kind` is absent from a hub before v3.111. */
export interface BranchRepair {
  id: string; kind?: "move"; job_id: string; repo: string; branch: string; tip: string; target: string; commits: { sha: string; subject: string }[]; why: string;
  state: "open" | "running" | "done" | "failed" | "outdated" | "declined"; note: string | null; created_at: string; updated_at: string;
}

/**
 * v3.111: a job's request to delete one ref, a branch or a `deleted/...` tag. `tip` is the object the ref holds, `commit`
 * the commit behind it. `others` (at most 50 of `others_total`) still hold that commit; `pull` is the open PR of the branch.
 */
export interface RefDeletion {
  id: string; kind: "delete"; job_id: string; repo: string; ref: string; tip: string; commit: string; others: string[]; others_total: number; pull: string | null;
  /** How many commits of the ref the default branch lacks, and the date of its commit. */
  commit_count: number; commit_date: string; why: string;
  /** The device that deletes the ref and keeps the backup. */
  device_name: string;
  /** `failed` and `outdated` are final: a new try is a new request. */
  state: BranchRepair["state"]; note: string | null;
  /** Set when `done`. */
  backup_path: string | null; backup_sha256: string | null; deleted_at: string | null;
  /** The device never said how it ended; `declineBranchRepair` lets the job go on. */
  lost: boolean; created_at: string; updated_at: string;
}

// ---- v3.73 PC timer agents ----

export type PcAgentName = "canvas" | "email" | "scholarships";

/** `days` empty = every day; `times` 1 to 6 of HH:MM (24 h), the PC's local time. */
export interface PcAgentSchedule {
  days: ("mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun")[];
  times: string[];
}

/** One immutable version; an edit or a revert writes the next one. Settings never hold a secret. */
export interface PcAgentVersion {
  device_id: string;
  agent: PcAgentName;
  version: number;
  settings: Record<string, unknown>;
  schedule: PcAgentSchedule;
  paused: boolean;
  /** person:<email> or device:<id> (the PC's seed, note "defaults"). */
  changed_by: string;
  changed_at: string;
  note: string | null;
}

export interface PcAgentPut {
  settings: Record<string, unknown>;
  schedule: PcAgentSchedule;
  paused: boolean;
  base_version: number;
  note?: string;
}

export interface PcAgentRunRequest {
  id: string;
  device_id: string;
  agent: PcAgentName;
  /** v3.75: a timer run, or a Canvas sign-in for `label`. */
  action: "run" | "login";
  label: string | null;
  state: "pending" | "claimed" | "done";
  created_by: string;
  created_at: string;
  claimed_at: string | null;
  finished_at: string | null;
  /** {ok, note} from the PC; null when a run timed out (a login that timed out says why). */
  result: { ok: boolean; note: string } | null;
}

export interface PcAgent extends PcAgentVersion {
  device_name: string;
  /** null until the PC's first status report. */
  status: { applied_version: number | null; next_run_at: string | null; timer_state: string | null; reported_at: string } | null;
  feed_health: { last_success_at: string | null; last_error_at: string | null; last_error: string | null } | null;
  /** The newest run of `qol:<agent>` on that device (a run that called the model); null when there is none. */
  last_run: { started_at: string; ended_at: string | null; outcome: "done" | "error" | "killed" | "unknown" | null } | null;
  run_request: Pick<PcAgentRunRequest, "id" | "state" | "created_by" | "created_at"> | null;
}

// ---- v3.97: the Taskmaster's checks of finished jobs ----

export type CheckState = "waiting" | "checking" | "settled";
export type CheckOutcome = "confirmed" | "problems" | "waits_owner" | "cannot_verify";
export type CheckProofItem = ({ kind: "cmd"; command: string; exit: number } | { kind: "ref"; ref: string } | { kind: "metric"; name: string; before: number; after?: number } | { kind: "link"; url: string }) & { excerpt?: string };
/** One tested function. `where`: on the live version, or on a copy of the live build. */
export interface CheckItem { title: string; kind: "e2e" | "check"; status: "pass" | "fail" | "skip"; where: "live" | "copy"; proof?: CheckProofItem[] }
export interface JobCheck {
  id: string; job_id: string; lane: Lane; round: number; trigger: "done" | "fix_done" | "todo_ticked" | "backlog";
  state: CheckState; outcome: CheckOutcome | null; items: CheckItem[];
  /** The tested commit per repo (lower-case owner/name). */
  versions: Record<string, string>;
  reason: string | null; job_closed_at: string | null; device_id: string | null; tries: number; not_before: string | null;
  queued_at: string; claimed_at: string | null; lease_expires_at: string | null; settled_at: string | null;
}
/** `token` is shown once and needed by release, result and fix. */
export interface ClaimedCheck extends JobCheck { token: string }
export interface CheckResultInput { token: string; outcome: CheckOutcome; reason?: string | null; versions: Record<string, string>; items: CheckItem[]; cleaned_up: boolean }
export interface CheckFixInput { token: string; fingerprint: string; title: string; evidence: string; fix_wanted: string; repo: string; related_repos?: string[]; existing_job_id?: string }
export type OwnerTodoState = "open" | "done" | "dismissed";
export interface OwnerTodo {
  id: string; lane: Lane; job_id: string; fingerprint: string; title: string; steps: string; blocks: string; state: OwnerTodoState;
  created_by: string; created_at: string; closed_by: string | null; closed_at: string | null;
}
export interface OwnerTodoInput { fingerprint: string; title: string; steps: string; blocks: string }
/** `linked` true: an open job already covers the problem. `todo` instead of `job` once the job's fix rounds are used. */
export type CheckFixResult = { linked: boolean; job: Job } | { linked: false; todo: OwnerTodo };
export interface CheckFix { check_id: string; fix_job_id: string; fingerprint: string; created: boolean; created_at: string; title: string; state: string }
/** `checked`: the latest check confirmed this finish of the job and none of its to-dos is open. */
export interface JobCheckStatus { job_id: string; checked: boolean; current: JobCheck | null; history: JobCheck[]; fixes: CheckFix[]; todos: OwnerTodo[] }
export interface CheckFilter { lane?: Lane; state?: CheckState }
export interface OwnerTodoFilter { lane?: Lane; state?: OwnerTodoState }
