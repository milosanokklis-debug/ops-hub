import { personCall } from "./helpers";

export interface Project {
  id: string; lane: string; title: string; drive: string; state: string; doc: string; doc_version: number; repos: string[];
  sections: { key: string; state: string; start_requested_at: string | null; job: { id: string; state: string } | null }[];
  jobs: { id: string; state: string; project_role: string; section_key: string | null }[];
  changes: { kind: string; text: string; section_key: string | null; job_id: string | null }[];
  usage: { runs: number; cost_usd: number; input_tokens: number; output_tokens: number };
  usage_manual: { runs: number; cost_usd: number; input_tokens: number; output_tokens: number };
}
let seq = 0;
export const body = (extra: Record<string, unknown> = {}) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", title: `Proj ${n}`, proposal: "Build a big thing", repos: ["o/main", "o/side"], idempotency_key: `proj-${n}`, ...extra };
};
export const newProject = async (extra: Record<string, unknown> = {}) => (await (await personCall("POST", "/projects", body(extra))).json()) as Project;
export const sec = (key: string, depends_on: string[] = [], extra: Record<string, unknown> = {}) => ({ key, title: `T ${key}`, summary: `Do ${key}`, repo: "o/main", depends_on, ...extra });
