import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";
import { rollupHeartbeats } from "../src/heartbeat-rollup";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

describe("v3.41 GET /admin/health", () => {
  it("returns cron, devices with metrics and history, outbox, feeds, red CI of hub repos and auditor last runs", async () => {
    const d = await makeDevice("hub");
    const quiet = await makeDevice("work");
    const hb = (at: string, cpu: number) => env.DB.prepare(
      `INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, cpu_pct, mem_pct, swap_pct, load1, units, timers)
       VALUES (?, ?, '0', 50, ?, 40, 1, 0.5, '{"ops-listener.service":"active"}', '{"sweep":"2026-11-10T11:00:00.000Z"}')`,
    ).bind(d.id, at, cpu);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO kv (key, value) VALUES ('cron_last_run', '2026-12-04T10:00:00.000Z') ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
      env.DB.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb) VALUES (?, ?, '0', 9)").bind(d.id, ago(8 * 1440)),
      hb(ago(30), 10), hb(ago(1), 20),
      env.DB.prepare("INSERT INTO notifications (id, kind, dedupe_key, title, body, state, created_at) VALUES ('n1', 'summary', 'n1', 't', 'b', 'queued', ?)").bind(ago(5)),
      env.DB.prepare("INSERT INTO notifications (id, kind, dedupe_key, title, body, state, created_at) VALUES ('n2', 'summary', 'n2', 't', 'b', 'held', ?)").bind(ago(9)),
      env.DB.prepare("INSERT INTO notifications (id, kind, dedupe_key, title, body, state, created_at) VALUES ('n3', 'summary', 'n3', 't', 'b', 'sent', ?)").bind(ago(20)),
      env.DB.prepare("INSERT INTO feed_health (device_id, feed, last_success_at, items, updated_at) VALUES (?, 'scholarships', ?, 3, ?)").bind(d.id, ago(60), ago(60)),
      env.DB.prepare("INSERT INTO ci_status (repo, workflow, branch, conclusion, run_url, updated_at) VALUES ('milosanokklis-debug/ops-hub', 'CI', 'main', 'failure', 'u1', ?)").bind(ago(3)),
      env.DB.prepare("INSERT INTO ci_status (repo, workflow, branch, conclusion, run_url, updated_at) VALUES ('Milosanokklis-debug/ops-controller', 'CI', 'main', 'success', 'u2', ?)").bind(ago(3)),
      env.DB.prepare("INSERT INTO ci_status (repo, workflow, branch, conclusion, run_url, updated_at) VALUES ('o/not-hub', 'CI', 'main', 'failure', 'u3', ?)").bind(ago(3)),
      env.DB.prepare("INSERT INTO agent_runs (device_id, lane, run_key, role, agent, started_at, ended_at, outcome, updated_at) VALUES (?, 'hub', 'a1', 'auditor', 'agent-audit', ?, ?, 'done', ?)").bind(d.id, ago(120), ago(110), ago(110)),
      env.DB.prepare("INSERT INTO agent_runs (device_id, lane, run_key, role, agent, started_at, ended_at, outcome, updated_at) VALUES (?, 'hub', 'a2', 'auditor', 'agent-audit', ?, ?, 'error', ?)").bind(d.id, ago(60), ago(50), ago(50)),
      env.DB.prepare("INSERT INTO agent_runs (device_id, lane, run_key, role, agent, started_at, updated_at) VALUES (?, 'hub', 'b1', 'builder', 'ops-builder', ?, ?)").bind(d.id, ago(5), ago(5)),
    ]);
    const r = await personCall("GET", "/admin/health");
    expect(r.status).toBe(200);
    const h = (await r.json()) as Record<string, unknown> & { devices: Record<string, unknown>[] };
    expect(h).toMatchObject({
      at: expect.any(String),
      cron: { last_run_at: "2026-12-04T10:00:00.000Z" },
      outbox: { pending: 2, oldest_at: expect.any(String) },
      feeds: [{ device_id: d.id, device_name: d.id, feed: "scholarships", last_success_at: expect.any(String), last_error_at: null, last_error: null, items: 3, updated_at: expect.any(String) }],
      ci: [
        { repo: "Milosanokklis-debug/ops-controller", workflow: "CI", conclusion: "success", run_url: "u2", updated_at: expect.any(String), red: false },
        { repo: "milosanokklis-debug/ops-hub", workflow: "CI", conclusion: "failure", run_url: "u1", updated_at: expect.any(String), red: true },
      ],
      auditors: [{ agent: "agent-audit", last_run_at: expect.any(String), last_outcome: "error" }],
    });
    const mine = h.devices.find((x) => x.id === d.id)!;
    expect(mine).toEqual({
      id: d.id, name: d.id, lane: "hub", last_heartbeat_at: expect.any(String),
      metrics: { cpu_pct: 20, mem_pct: 40, swap_pct: 1, disk_free_gb: 50, load1: 0.5 },
      units: { "ops-listener.service": "active" }, timers: { clean: null, watchdog: null, update: null, sweep: "2026-11-10T11:00:00.000Z" },
      metrics_history: [], // v3.54: served from heartbeat_hourly, which no rollup has filled yet
    });
    expect(h.devices.find((x) => x.id === quiet.id)).toEqual({
      id: quiet.id, name: quiet.id, lane: "work", last_heartbeat_at: null, metrics: null, units: null, timers: null, metrics_history: [],
    });
    expect((h.outbox as { oldest_at: string }).oldest_at).toBe((await env.DB.prepare("SELECT created_at FROM notifications WHERE id = 'n2'").first<{ created_at: string }>())?.created_at);
  });

  it("v3.54 metrics_history holds one hourly point per hour from heartbeat_hourly, oldest first", async () => {
    const d = await makeDevice("hub");
    const H = 3_600_000;
    const prev = Math.floor(Date.now() / H) * H - H;
    await env.DB.batch(Array.from({ length: 120 }, (_, i) => env.DB.prepare(
      "INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, cpu_pct, mem_pct, swap_pct, load1) VALUES (?, ?, '0', ?, ?, 40, NULL, 1)",
    ).bind(d.id, new Date(prev + i * 60_000).toISOString(), 200 - i, i)));
    await rollupHeartbeats(env.DB, Date.now());
    const h = (await (await personCall("GET", "/admin/health")).json()) as { devices: { id: string; metrics_history: unknown[] }[] };
    expect(h.devices.find((x) => x.id === d.id)!.metrics_history).toEqual([
      { at: new Date(prev).toISOString(), cpu_pct: 29.5, mem_pct: 40, swap_pct: null, disk_free_gb: 141, load1: 1 },
      { at: new Date(prev + H).toISOString(), cpu_pct: 89.5, mem_pct: 40, swap_pct: null, disk_free_gb: 81, load1: 1 },
    ]);
  });

  it("v3.54 metrics_history has at most 168 hourly points, also at an exact hour start", async () => {
    const d = await makeDevice("hub");
    const H = 3_600_000;
    const now = Date.parse("2026-11-20T12:00:00.000Z");
    await env.DB.batch(Array.from({ length: 170 }, (_, k) => env.DB.prepare("INSERT INTO heartbeat_hourly (device_id, hour, cpu_pct) VALUES (?, ?, ?)")
      .bind(d.id, new Date(now - k * H).toISOString(), k)));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      const h = (await (await personCall("GET", "/admin/health")).json()) as { devices: { id: string; metrics_history: { at: string }[] }[] };
      const points = h.devices.find((x) => x.id === d.id)!.metrics_history;
      expect(points).toHaveLength(168);
      expect(points[0].at).toBe(new Date(now - 167 * H).toISOString());
      expect(points[167].at).toBe(new Date(now).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows a person and a hub device; 403 for personal and work devices and a console turn", async () => {
    expect((await personCall("GET", "/admin/health")).status).toBe(200);
    const hub = await makeDevice("hub");
    expect((await deviceCall(hub, "GET", "/admin/health")).status).toBe(200);
    for (const lane of ["personal", "work"] as const) expect((await deviceCall(await makeDevice(lane), "GET", "/admin/health")).status, lane).toBe(403);
    expect((await consoleCall(hub, "GET", "/admin/health", undefined, await consoleTurn(hub))).status).toBe(403);
  });
});
