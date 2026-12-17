import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { tick } from "./loop-helpers";

interface Command { id: string; kind: string; device_id: string; device_name?: string; state: string; created_at: string; created_by: string; started_at: string | null; finished_at: string | null; result: Record<string, unknown> | null }

const result = (o: Record<string, unknown> = {}) => ({
  command_id: null, trigger: "command", device: "agent@pc", status: "ok",
  started_at: "2026-11-28T10:00:00Z", finished_at: "2026-11-28T10:01:00Z",
  repos: [{ name: "ops-controller", path: "~/code/ops-controller", before: "a", after: "b", result: "updated", detail: "fast-forward" }],
  steps: [{ name: "setup", result: "ok", detail: "" }],
  summary: "1 repo updated", ...o,
});

async function create(devices: "all" | string[] | { lane: string }): Promise<Command[]> {
  const res = await personCall("POST", "/commands", { kind: "update", devices });
  expect(res.status).toBe(200);
  return (await res.json()) as Command[];
}

async function claim(d: TestDevice): Promise<Response> {
  return deviceCall(d, "POST", "/commands/claim");
}

describe("device commands (v3.12)", () => {
  it("claim with nothing pending is 204 with no body", async () => {
    const d = await makeDevice("work");
    const res = await claim(d);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  });

  it("claim moves the pending command to running once; the result sets it done; a repeat is 409", async () => {
    const d = await makeDevice("personal");
    const [cmd] = await create([d.id]);
    expect(cmd).toMatchObject({ kind: "update", device_id: d.id, state: "pending", started_at: null, result: null, created_by: "person:owner@example.edu" });
    const res = await claim(d);
    expect(res.status).toBe(200);
    const got = (await res.json()) as Command;
    expect(got).toMatchObject({ id: cmd.id, state: "running" });
    expect(typeof got.started_at).toBe("string");
    expect((await claim(d)).status).toBe(204);

    const done = await deviceCall(d, "POST", `/commands/${cmd.id}/result`, result({ command_id: cmd.id }));
    expect(done.status).toBe(200);
    const body = (await done.json()) as Command;
    expect(body).toMatchObject({ id: cmd.id, state: "done", result: { status: "ok", summary: "1 repo updated" } });
    expect(typeof body.finished_at).toBe("string");
    expect((await deviceCall(d, "POST", `/commands/${cmd.id}/result`, result({ command_id: cmd.id }))).status).toBe(409);
  });

  it("another device's command is 403, an unknown one 404", async () => {
    const a = await makeDevice("work");
    const b = await makeDevice("work");
    const [cmd] = await create([a.id]);
    expect((await claim(a)).status).toBe(200);
    expect((await claim(b)).status).toBe(204);
    expect((await deviceCall(b, "POST", `/commands/${cmd.id}/result`, result())).status).toBe(403);
    expect((await deviceCall(a, "POST", "/commands/nope/result", result())).status).toBe(404);
  });

  it("a bad status or trigger is 422; over-long detail and summary are truncated, unknown fields kept", async () => {
    const d = await makeDevice("work");
    const [cmd] = await create([d.id]);
    await claim(d);
    for (const bad of [result({ status: "great" }), result({ trigger: "cron" }), result({ repos: "x" }), { status: "ok" }]) {
      expect((await deviceCall(d, "POST", `/commands/${cmd.id}/result`, bad)).status, JSON.stringify(bad)).toBe(422);
    }
    const long = result({
      summary: "s".repeat(3000), future_field: 1,
      repos: [{ name: "r", path: "p", before: "a", after: "a", result: "failed", detail: "d".repeat(900) }],
      steps: [{ name: "s", result: "failed", detail: "e".repeat(600) }],
    });
    const res = await deviceCall(d, "POST", `/commands/${cmd.id}/result`, long);
    expect(res.status).toBe(200);
    const r = ((await res.json()) as Command).result as { summary: string; future_field: number; repos: Array<{ detail: string }>; steps: Array<{ detail: string }> };
    expect(r.summary.length).toBe(2000);
    expect(r.repos[0].detail.length).toBe(500);
    expect(r.steps[0].detail.length).toBe(500);
    expect(r.future_field).toBe(1);
  });

  it("POST /d/v1/updates stores a timer run and keeps only the latest 10 per device", async () => {
    const d = await makeDevice("work");
    for (let i = 0; i < 12; i++) {
      const res = await deviceCall(d, "POST", "/updates", result({ trigger: "timer", summary: `run ${i}` }));
      expect(res.status).toBe(200);
    }
    expect((await deviceCall(d, "POST", "/updates", result({ status: "bad" }))).status).toBe(422);
    const rows = await env.DB.prepare("SELECT result FROM device_updates WHERE device_id = ? ORDER BY id").bind(d.id).all<{ result: string }>();
    expect(rows.results.map((r) => JSON.parse(r.result).summary)).toEqual(Array.from({ length: 10 }, (_, i) => `run ${i + 2}`));
    const list = (await (await personCall("GET", "/updates")).json()) as Array<{ device_id: string; device_name: string; result: { summary: string } }>;
    const mine = list.filter((u) => u.device_id === d.id);
    expect(mine.length).toBe(10);
    expect(mine[0]).toMatchObject({ device_name: d.id, result: { summary: "run 11" } });
  });

  it("POST /d/v1/updates takes trigger merge with a job_id; an unknown trigger is still 422", async () => {
    const d = await makeDevice("work");
    const ok = await deviceCall(d, "POST", "/updates", result({ trigger: "merge", job_id: "j-1" }));
    expect(ok.status).toBe(200);
    expect((await deviceCall(d, "POST", "/updates", result({ trigger: "merged" }))).status).toBe(422);
    const row = await env.DB.prepare("SELECT result FROM device_updates WHERE device_id = ? ORDER BY id DESC").bind(d.id).first<{ result: string }>();
    expect(JSON.parse(row!.result)).toMatchObject({ trigger: "merge", job_id: "j-1" });
  });

  it("devices: all creates one per device; a repeat while active returns the same ids", async () => {
    const a = await makeDevice("work");
    const b = await makeDevice("personal");
    const first = await create("all");
    const mine = first.filter((c) => c.device_id === a.id || c.device_id === b.id);
    expect(mine.length).toBe(2);
    const n = (await env.DB.prepare("SELECT count(*) AS n FROM devices").first<{ n: number }>())!.n;
    expect(first.length).toBe(n);
    await claim(a);
    const again = await create("all");
    expect(again.map((c) => c.id).sort()).toEqual(first.map((c) => c.id).sort());
    expect(again.find((c) => c.device_id === a.id)!.state).toBe("running");
    const one = await create([b.id, b.id]);
    expect(one.map((c) => c.id)).toEqual([first.find((c) => c.device_id === b.id)!.id]);
  });

  it("unknown device, unknown kind or extra keys are 422 and create nothing", async () => {
    const d = await makeDevice("work");
    for (const b of [
      { kind: "update", devices: [d.id, "no-such-device"] },
      { kind: "reboot", devices: "all" },
      { kind: "update", devices: "some" },
      { kind: "update", devices: [] },
      { kind: "update", devices: "all", extra: 1 },
    ]) {
      expect((await personCall("POST", "/commands", b)).status, JSON.stringify(b)).toBe(422);
    }
    expect((await env.DB.prepare("SELECT count(*) AS n FROM commands WHERE device_id = ?").bind(d.id).first<{ n: number }>())!.n).toBe(0);
  });

  it("GET /v1/commands lists newest first with results and device names, since filters", async () => {
    const d = await makeDevice("work");
    const [c1] = await create([d.id]);
    await claim(d);
    await deviceCall(d, "POST", `/commands/${c1.id}/result`, result({ command_id: c1.id }));
    const [c2] = await create([d.id]);
    expect(c2.id).not.toBe(c1.id);
    const list = (await (await personCall("GET", "/commands")).json()) as Command[];
    const mine = list.filter((c) => c.device_id === d.id);
    expect(mine.map((c) => c.id)).toEqual([c2.id, c1.id]);
    expect(mine[1]).toMatchObject({ state: "done", device_name: d.id, result: { status: "ok" } });
    const later = (await (await personCall("GET", `/commands?since=${encodeURIComponent(c2.created_at)}`)).json()) as Command[];
    expect(later.some((c) => c.id === c1.id)).toBe(false);
    expect((await personCall("GET", "/commands?since=yesterday")).status).toBe(422);
  });

  it("a command running over 6 h is timed out, so a new POST creates a new command; a late result is 409", async () => {
    const d = await makeDevice("work");
    const [old] = await create([d.id]);
    await claim(d);
    await env.DB.prepare("UPDATE commands SET started_at = ? WHERE id = ?").bind(new Date(Date.now() - 7 * 3600_000).toISOString(), old.id).run();
    const [fresh] = await create([d.id]);
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.state).toBe("pending");
    const row = await env.DB.prepare("SELECT state, result, finished_at FROM commands WHERE id = ?").bind(old.id).first<{ state: string; result: string | null; finished_at: string | null }>();
    expect(row).toMatchObject({ state: "done", result: null });
    expect(row!.finished_at).not.toBeNull();
    expect((await deviceCall(d, "POST", `/commands/${old.id}/result`, result({ command_id: old.id }))).status).toBe(409);
  });

  it("a running sweep command is not finished by an UpdateResult: 409 bad_state, still running", async () => {
    const d = await makeDevice("work");
    await env.DB.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by, started_at) VALUES ('sw-1', 'sweep', ?, 'running', ?, 'service:hub', ?)")
      .bind(d.id, new Date().toISOString(), new Date().toISOString()).run();
    const res = await deviceCall(d, "POST", "/commands/sw-1/result", result({ command_id: "sw-1" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "bad_state" });
    const row = await env.DB.prepare("SELECT state, result FROM commands WHERE id = 'sw-1'").first();
    expect(row).toMatchObject({ state: "running", result: null });
  });

  it("the minute tick times out a command running over 6 h", async () => {
    const d = await makeDevice("work");
    const [cmd] = await create([d.id]);
    await claim(d);
    await tick(Date.now());
    expect((await env.DB.prepare("SELECT state FROM commands WHERE id = ?").bind(cmd.id).first<{ state: string }>())!.state).toBe("running");
    await tick(Date.now() + 6 * 3600_000 + 60_000);
    expect((await env.DB.prepare("SELECT state FROM commands WHERE id = ?").bind(cmd.id).first<{ state: string }>())!.state).toBe("done");
  });

  it("a device caller gets 404 on the person routes; a person gets 404 on the device routes", async () => {
    const d = await makeDevice("work");
    expect((await deviceCall(d, "POST", "/commands", { kind: "update", devices: "all" })).status).toBe(404);
    expect((await deviceCall(d, "GET", "/commands")).status).toBe(404);
    expect((await deviceCall(d, "GET", "/updates")).status).toBe(404);
    expect((await personCall("POST", "/commands/claim")).status).toBe(404);
    expect((await personCall("POST", "/updates", result())).status).toBe(404);
  });
});

describe("command targets (v3.13)", () => {
  const laneOf = async (id: string) => (await env.DB.prepare("SELECT lane FROM devices WHERE id = ?").bind(id).first<{ lane: string }>())?.lane;

  it("{ lane } creates commands only for that lane's devices", async () => {
    const w = await makeDevice("work");
    const p = await makeDevice("personal");
    const got = await create({ lane: "work" });
    expect(got.map((c) => c.device_id)).toContain(w.id);
    expect(got.map((c) => c.device_id)).not.toContain(p.id);
    for (const c of got) expect(await laneOf(c.device_id)).toBe("work");
    expect(await countRows("commands", "device_id = ?", p.id)).toBe(0);
    const pg = await create({ lane: "personal" });
    expect(pg.map((c) => c.device_id)).toContain(p.id);
    for (const c of pg) expect(await laneOf(c.device_id)).toBe("personal");
  });

  it("a list of ids and \"all\" still work for a person", async () => {
    const a = await makeDevice("work");
    const b = await makeDevice("personal");
    expect((await create([a.id])).map((c) => c.device_id)).toEqual([a.id]);
    expect((await create("all")).map((c) => c.device_id)).toEqual(expect.arrayContaining([a.id, b.id]));
  });

  it("a bad lane, an empty list or a bad target shape is 422", async () => {
    for (const devices of [{ lane: "home" }, { lane: "work", extra: 1 }, {}, [], null, 5]) {
      const r = await personCall("POST", "/commands", { kind: "update", devices });
      expect(r.status, JSON.stringify(devices)).toBe(422);
    }
  });

  it("a device cannot create commands for its lane or for all (404)", async () => {
    const d = await makeDevice("work");
    for (const devices of [{ lane: "work" }, "all", [d.id]]) expect((await deviceCall(d, "POST", "/commands", { kind: "update", devices })).status).toBe(404);
  });

  it("GET /commands and /updates filter by ?lane= and ?device=", async () => {
    const w = await makeDevice("work");
    const p = await makeDevice("personal");
    await create([w.id, p.id]);
    for (const d of [w, p]) expect((await deviceCall(d, "POST", "/updates", result({ trigger: "timer" }))).status).toBe(200);
    for (const path of ["/commands", "/updates"]) {
      const byLane = (await (await personCall("GET", `${path}?lane=work`)).json()) as { device_id: string }[];
      expect(byLane.map((x) => x.device_id)).toContain(w.id);
      for (const x of byLane) expect(await laneOf(x.device_id)).toBe("work");
      const byDev = (await (await personCall("GET", `${path}?device=${p.id}`)).json()) as { device_id: string }[];
      expect(byDev.length).toBeGreaterThan(0);
      expect(byDev.every((x) => x.device_id === p.id)).toBe(true);
      expect((await personCall("GET", `${path}?lane=home`)).status).toBe(422);
    }
  });
});

describe("update results v3.69 (c1fe0551)", () => {
  type Latest = { converged: boolean; updates: { device_id: string; result: { instance?: string; summary: string } }[] };
  const latest = async (q = "") => (await (await personCall("GET", `/updates?latest=1${q}`)).json()) as Latest;
  const v = (sha: string) => ({ default: { "ops-controller": sha }, hub: { "ops-controller": sha } });

  it("takes status deferred and the optional instance, versions and retry fields", async () => {
    const d = await makeDevice("personal");
    const retry = { attempt: 1, next_at: "2026-11-28T10:16:00Z" };
    const res = await deviceCall(d, "POST", "/updates", result({ status: "deferred", instance: "hub", versions: v("abc"), retry }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT result FROM device_updates WHERE device_id = ?").bind(d.id).first<{ result: string }>();
    expect(JSON.parse(row!.result)).toMatchObject({ status: "deferred", instance: "hub", versions: v("abc"), retry });
    expect((await deviceCall(d, "POST", "/updates", result({ instance: 7 }))).status).toBe(422);
    expect((await deviceCall(d, "POST", "/updates", result({ versions: "x" }))).status).toBe(422);
    expect((await deviceCall(d, "POST", "/updates", result({ retry: "soon" }))).status).toBe(422);
    const long = await deviceCall(d, "POST", "/updates", result({ instance: "x".repeat(80), versions: { big: "y".repeat(9000) } }));
    expect(long.status).toBe(200);
    const kept = JSON.parse((await env.DB.prepare("SELECT result FROM device_updates WHERE device_id = ? ORDER BY id DESC").bind(d.id).first<{ result: string }>())!.result);
    expect(kept.instance).toHaveLength(50);
    expect(kept.versions).toBeUndefined();
  });

  it("GET /updates?latest=1 over two devices: converged false while their shas differ, true once they match", async () => {
    const from = new Date(Date.now() - 1).toISOString();
    const [a, b] = [await makeDevice("hub"), await makeDevice("hub")];
    const post = (d: typeof a, sha: string) => deviceCall(d, "POST", "/updates", result({ versions: { default: { "ops-controller": sha } } }));
    expect((await post(a, "new")).status).toBe(200);
    expect((await post(b, "old")).status).toBe(200);
    const q = `&lane=hub&since=${encodeURIComponent(from)}`;
    let got = await latest(q);
    expect(got.updates.map((u) => u.device_id).sort()).toEqual([a.id, b.id].sort());
    expect(got.converged).toBe(false);
    expect((await post(b, "new")).status).toBe(200);
    got = await latest(q);
    expect(got.updates).toHaveLength(2);
    expect(got.converged).toBe(true);
  });

  it("GET /updates?latest=1 lists the latest result per device and instance, and whether they converged", async () => {
    const a = await makeDevice("hub");
    const b = await makeDevice("hub");
    for (const [d, sum, inst, sha] of [[a, "a1", undefined, "old"], [a, "a2", undefined, "new"], [a, "a-hub", "hub", "new"], [b, "b1", undefined, "new"]] as const)
      expect((await deviceCall(d, "POST", "/updates", result({ summary: sum, versions: { default: { "ops-controller": sha } }, ...(inst ? { instance: inst } : {}) }))).status).toBe(200);
    let got = await latest("&lane=hub");
    expect(Array.isArray(got.updates)).toBe(true);
    const mine = got.updates.filter((u) => [a.id, b.id].includes(u.device_id)).map((u) => u.result.summary).sort();
    expect(mine).toEqual(["a-hub", "a2", "b1"]);
    got = await latest(`&device=${a.id}`);
    expect(got.updates.map((u) => u.result.summary).sort()).toEqual(["a-hub", "a2"]);
    expect(got.converged).toBe(true);
    expect((await deviceCall(b, "POST", "/updates", result({ summary: "b2", versions: { default: { "ops-controller": "other" } } }))).status).toBe(200);
    const both = await Promise.all([a, b].map((d) => latest(`&device=${d.id}`)));
    expect(both.map((x) => x.converged)).toEqual([true, true]);
    expect((await deviceCall(a, "POST", "/updates", result({ summary: "a-hub2", instance: "hub", versions: { hub: { "ops-controller": "other" } } }))).status).toBe(200);
    expect((await latest(`&device=${a.id}`)).converged).toBe(false);
    expect(Array.isArray(await (await personCall("GET", "/updates")).json())).toBe(true);
  });
});
