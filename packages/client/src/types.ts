/** Objects of the ops-hub Shared contract v1. */
export type Lane = "personal" | "work";
export type TaskSource = "canvas" | "gmail" | "scholarship" | "manual";
export type TaskKind = "homework" | "email" | "application" | "personal";
export type TaskStatus = "open" | "in_progress" | "done" | "dropped";
export type JobState = "ready" | "claimed" | "questions" | "running" | "review" | "done" | "failed" | "dead";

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
}

export interface Job {
  id: string;
  lane: Lane;
  repo: string;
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
}
export interface JobInput { lane: Lane; repo: string; path: string; title: string; prompt: string; idempotency_key: string }
export interface ReportInput { note: string; state?: "running" | "review"; /** v2 */ pr_url?: string }
export interface CompleteInput { result: "done" | "failed"; pr_url?: string; note?: string }

export interface HeartbeatInput { running_jobs: number | string[]; disk_free_gb: number }
export interface Heartbeat { at: string; running_jobs: number | string[]; disk_free_gb: number | null }
export interface Device { id: string; name: string; lane: Lane; public_key: string; created_at: string; last_heartbeat: Heartbeat | null }
export interface DeviceInput { name: string; lane: Lane; public_key: string }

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
}

export type UsageStateValue = "ok" | "near_limit";
export interface UsageInput { state: UsageStateValue; ttl_min?: number; lane?: Lane }
export interface UsageState { lane: Lane; state: UsageStateValue; set_at: string; expires_at: string | null }

export interface BlockInput { id: string; start_at: string; end_at: string; title: string; task_ids: string[]; job_id: string | null }
export interface Block extends BlockInput { lane: Lane; checked_at: string | null }
export interface CalendarEvent { start_at: string; end_at: string; title: string }
export interface ScheduleInput { from: string; to: string; blocks: BlockInput[]; events: CalendarEvent[] }
export interface ScheduleSynced { blocks: number; events: number; synced_at: string }
export interface Schedule { blocks: Block[]; events: CalendarEvent[]; synced_at: string | null }

export type ProposalKind = "add" | "move" | "delete" | "other";
export type ProposalState = "pending" | "approved" | "rejected";
export interface ProposalInput { kind: ProposalKind; title: string; detail?: Record<string, unknown> }
export interface Proposal {
  id: string; kind: ProposalKind; title: string; detail: Record<string, unknown>; state: ProposalState;
  created_at: string; created_by: string; decided_at: string | null; decided_by: string | null;
}

export type NotificationKind = "summary" | "progress" | "checkin" | "warning" | "proposal" | "offline" | "dead";
export interface NotificationAction { label: string; url: string }
export interface NotificationItem { task_id: string; title: string; actions: NotificationAction[] }
export interface HubNotification {
  id: string; kind: NotificationKind; dedupe_key: string; title: string; body: string;
  actions: NotificationAction[]; items: NotificationItem[];
  state: "queued" | "held" | "sent" | "failed"; hold_until: string | null;
  created_at: string; sent_at: string | null; last_error: string | null;
}

export type MessageRole = "user" | "assistant" | "tool";
export interface MessageInput { role: MessageRole; text: string; data?: Record<string, unknown> }
export interface ConversationMessage { id: string; conversation_id: string; role: MessageRole; text: string; data: Record<string, unknown>; at: string }
