import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { personCall } from "./helpers";
import { resetConsoles } from "./console-helpers";
import { newProject, type Project } from "./project-helpers";

interface View { lane: string; terminal: number; name: string; project_id: string | null; pending: { owner: boolean } }

const hubProject = (extra: Record<string, unknown> = {}) => newProject({ lane: "hub", repos: ["milosanokklis-debug/ops-hub"], ...extra });

beforeEach(async () => {
  await resetConsoles();
});

describe("project console terminals (v3.75)", () => {
  it("opens once per project above the lane terminals, outside the lane's list and cap", async () => {
    for (let i = 0; i < 2; i++) expect((await personCall("POST", "/consoles/hub/terminals", {})).status).toBe(201);
    const p: Project = await hubProject({ title: "A project with a rather long title that goes past forty" });
    expect((await personCall("GET", `/projects/${p.id}/console`)).status).toBe(404);
    const a = await personCall("POST", `/projects/${p.id}/console`, {});
    expect(a.status).toBe(201);
    const first = (await a.json()) as View;
    const b = await personCall("POST", `/projects/${p.id}/console`, {});
    expect(b.status).toBe(200);
    const again = (await b.json()) as View;
    expect(again.terminal).toBe(first.terminal);
    expect(first).toMatchObject({ lane: "hub", terminal: 4, project_id: p.id, name: "A project with a rather long title that g" });
    expect(((await (await personCall("GET", `/projects/${p.id}/console`)).json()) as View).terminal).toBe(4);

    const list = (await (await personCall("GET", "/consoles/hub/terminals")).json()) as View[];
    expect(list.map((t) => t.terminal)).toEqual([1, 2, 3]);
    expect((await personCall("POST", "/consoles/hub/terminals", {})).status).toBe(409);

    expect((await personCall("POST", `/consoles/hub/messages?terminal=4`, { text: "hi" })).status).toBe(201);
    const row = await env.DB.prepare("SELECT owner_waiting_at FROM consoles WHERE lane = 'hub' AND terminal = 4").first<{ owner_waiting_at: string | null }>();
    expect(row?.owner_waiting_at).not.toBeNull();
    const close = await personCall("POST", "/consoles/hub/terminals/4/close", {});
    expect(close.status).toBe(409);
    expect(((await close.json()) as { error: string }).error).toBe("project_console");
  });

  it("an unknown project is 404", async () => {
    expect((await personCall("POST", "/projects/nope/console", {})).status).toBe(404);
  });
});
