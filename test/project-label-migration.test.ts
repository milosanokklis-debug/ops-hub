import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newProject } from "./project-helpers";

describe("migration 0054 (project label)", () => {
  it("step 1: a new project has a null label, and a label written reads back", async () => {
    const p = await newProject();
    const label = () => env.DB.prepare("SELECT label FROM projects WHERE id = ?").bind(p.id).first<string | null>("label");
    expect(await label()).toBeNull();
    await env.DB.prepare("UPDATE projects SET label = 'ongoing' WHERE id = ?").bind(p.id).run();
    expect(await label()).toBe("ongoing");
  });
});
