import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { consoleNotice, enqueue } from "../src/notify";
import { projectsLoop } from "../src/projects";
import { deviceCall, makeDevice, personCall } from "./helpers";
import { newProject, sec } from "./project-helpers";

describe("migration 0054 (console and helpmee notifications)", () => {
  it("step 1: a console notification with a link is stored; the old notification and its items survive", async () => {
    const mig = env.MIG_DB;
    const all = env.TEST_MIGRATIONS;
    expect(all.map((m) => m.name)).toContain("0054_push_console_helpmee.sql");
    await applyD1Migrations(mig, all.filter((m) => m.name < "0054"));
    const at = "2026-12-01T10:00:00.000Z";
    await mig.batch([
      mig.prepare("INSERT INTO tasks (id, source, source_id, lane, kind, title, status, important, created_at, updated_at) VALUES ('t1', 'manual', 't1', 'personal', 'homework', 't', 'open', 0, ?, ?)").bind(at, at),
      mig.prepare("INSERT INTO notifications (id, kind, dedupe_key, title, body, state, created_at) VALUES ('n-old', 'progress', 'progress:old', 'P', 'B', 'sent', ?)").bind(at),
      mig.prepare("INSERT INTO notification_items (notification_id, task_id, title) VALUES ('n-old', 't1', 'Task')"),
    ]);
    await applyD1Migrations(mig, all);
    await mig.batch(enqueue(mig, { kind: "console", dedupe_key: "console:personal:1:turn1", title: "Personal console replied", body: "hi", link: "/ops/voice" }, Date.now()));
    expect(await mig.prepare("SELECT kind, title, body, link FROM notifications WHERE dedupe_key = 'console:personal:1:turn1'").first())
      .toEqual({ kind: "console", title: "Personal console replied", body: "hi", link: "/ops/voice" });
    expect(await mig.prepare("SELECT kind, link FROM notifications WHERE id = 'n-old'").first()).toEqual({ kind: "progress", link: null });
    expect((await mig.prepare("SELECT notification_id, task_id, title FROM notification_items").all()).results).toEqual([{ notification_id: "n-old", task_id: "t1", title: "Task" }]);
    expect((await mig.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});

describe("per-lane console notice (v3.87)", () => {
  it("step 3: hub and personal get the reply without markdown, cut at 140 chars; work gets no text", () => {
    const md = "## Plan\n\n- **one** `two` and [three](https://x.test)\n> four_five";
    expect(consoleNotice("hub", md)).toEqual({ title: "Hub console replied", body: "Plan - one two and three four_five", link: "/ops/voice" });
    expect(consoleNotice("personal", "y".repeat(300)).body).toBe("y".repeat(140));
    expect(consoleNotice("work", md)).toEqual({ title: "Work console replied", body: "", link: "/ops/voice" });
  });
});

describe("HELPMEE notification (v3.87)", () => {
  const helpmees = async (jobId: string) => (await env.DB.prepare(
    "SELECT kind, title, body, link FROM notifications WHERE dedupe_key IN (SELECT 'helpmee:' || id FROM job_flags WHERE job_id = ?)",
  ).bind(jobId).all()).results;
  const v3Job = async (lane: string) => {
    const id = `pw-${crypto.randomUUID()}`;
    const at = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
       VALUES (?, ?, 'o/r', '.', 'T', 'p', ?, 'review', 0, ?, ?, 'v3')`,
    ).bind(id, lane, id, at, at).run();
    return id;
  };

  it("step 4: an owner question on a personal job queues one helpmee with the job link; a second helpmee while active adds none", async () => {
    const id = await v3Job("personal");
    const d = await makeDevice("personal");
    expect((await deviceCall(d, "POST", `/queue/${id}/ask`, { text: "**Which** DB?", audience: "owner" })).status).toBe(200);
    expect(await helpmees(id)).toEqual([{ kind: "helpmee", title: "Personal job needs you", body: "Which DB?", link: `/ops/jobs/${id}` }]);
    expect((await personCall("POST", `/jobs/${id}/flags`, { kind: "helpmee", reason: "again" })).status).toBe(200);
    expect(await helpmees(id)).toHaveLength(1);
  });

  it("step 4: a Steven question queues none; a work job's helpmee has no body", async () => {
    const id = await v3Job("personal");
    const d = await makeDevice("personal");
    expect((await deviceCall(d, "POST", `/queue/${id}/ask`, { text: "steven?", audience: "steven" })).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM job_flags WHERE job_id = ? AND kind = 'question'").bind(id).first()).toEqual({ n: 1 });
    expect(await helpmees(id)).toEqual([]);
    const wid = await v3Job("work");
    const w = await makeDevice("work");
    expect((await deviceCall(w, "POST", `/queue/${wid}/ask`, { text: "work secret", audience: "owner" })).status).toBe(200);
    expect(await helpmees(wid)).toEqual([{ kind: "helpmee", title: "Work job needs you", body: "", link: `/ops/jobs/${wid}` }]);
  });

  it("step 4: the auto-retry cap raises exactly one helpmee notification", async () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const p = await newProject();
    expect((await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] })).status).toBe(200);
    expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
    expect((await personCall("POST", `/projects/${p.id}/drive`, { drive: "auto" })).status).toBe(200);
    await projectsLoop(env.DB, now - 3 * 86_400_000);
    const job = await env.DB.prepare("SELECT id FROM jobs WHERE project_id = ? AND project_role = 'section'").bind(p.id).first<{ id: string }>();
    await env.DB.prepare("UPDATE jobs SET state = 'dead', attempts = 3, note = 'boom', auto_retries = 3, updated_at = ? WHERE id = ?").bind(new Date(now - 600 * 60_000).toISOString(), job!.id).run();
    await projectsLoop(env.DB, now);
    await projectsLoop(env.DB, now + 5 * 60_000);
    expect(await helpmees(job!.id)).toEqual([{ kind: "helpmee", title: "Work job needs you", body: "", link: `/ops/jobs/${job!.id}` }]);
  });
});
