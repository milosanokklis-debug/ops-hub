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
export interface ReportInput { note?: string; state?: "running" | "review" }
export interface CompleteInput { result: "done" | "failed"; pr_url?: string; note?: string }

export interface HeartbeatInput { running_jobs: number | string[]; disk_free_gb: number }
export interface Heartbeat { at: string; running_jobs: number | string[]; disk_free_gb: number | null }
export interface Device { id: string; name: string; lane: Lane; public_key: string; created_at: string; last_heartbeat: Heartbeat | null }
export interface DeviceInput { name: string; lane: Lane; public_key: string }

export interface HubEvent { id: number; at: string; actor: string; type: string; subject_id: string; data: Record<string, unknown> }
