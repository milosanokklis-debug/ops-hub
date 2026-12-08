import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { personCall } from "./helpers";

describe("migration 0017 (projects)", () => {
  it("step 1: a job reads project_id, section_key and project_role as null; the project tables exist", async () => {
    const key = `pm-${crypto.randomUUID()}`;
    const r = await personCall("POST", "/jobs", { lane: "work", repo: "o/pm", path: ".", title: "t", prompt: "p", idempotency_key: key });
    const { id } = (await r.json()) as { id: string };
    const job = (await (await personCall("GET", `/jobs/${id}`)).json()) as Record<string, unknown>;
    expect(job).toMatchObject({ project_id: null, section_key: null, project_role: null });
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'project%' ORDER BY name").all<{ name: string }>();
    expect(results.map((t) => t.name)).toEqual(["project_changes", "project_schedules", "project_sections", "projects"]);
  });
});

describe("migration 0025 (section start request)", () => {
  it("step 1: project_sections has a nullable start_requested_at", async () => {
    const { results } = await env.DB.prepare("SELECT name, \"notnull\" AS nn FROM pragma_table_info('project_sections') WHERE name = 'start_requested_at'").all<{ name: string; nn: number }>();
    expect(results).toEqual([{ name: "start_requested_at", nn: 0 }]);
  });
});
