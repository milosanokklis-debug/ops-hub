import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { iso } from "../src/time";
import { conciergeToken, consoleCall, consoleTurn, relayedTurn } from "./console-helpers";
import { makeDevice, type TestDevice } from "./helpers";
import { clearLanes, HOUR, job } from "./report-helpers";

/** Contract v3.121: a console asks for its lane's status report, the Concierge for each lane's. */
let work: TestDevice;
let hub: TestDevice;
beforeEach(async () => {
  await clearLanes();
  [work, hub] = [await makeDevice("work"), await makeDevice("hub")];
  for (const lane of ["personal", "work", "hub"]) await job(`${lane}-run`, Date.now(), { lane, title: `The ${lane} secret` });
});

const ask = async (d: TestDevice, path: string, token?: string) => {
  const r = await consoleCall(d, "GET", path, undefined, token);
  return { status: r.status, body: (await r.json()) as { lane?: string; text?: string; error?: string } };
};
const marker = (key: string, at: number) => env.DB.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").bind(`report:${key}`, JSON.stringify({ hash: "h", at: iso(at) })).run();
const markers = async () => (await env.DB.prepare("SELECT key, value FROM kv WHERE key LIKE 'report:%' ORDER BY key").all()).results;

describe("GET /console/report", () => {
  it("gives a lane console its own lane's report and no other lane's", async () => {
    const token = await consoleTurn(work);
    const own = await ask(work, "/console/report", token);
    expect(own).toEqual({ status: 200, body: { lane: "work", text: "Status of the work lane\n\nRunning\nGeneral\n- The work secret (being built)" } });
    expect(await ask(work, "/console/report?lane=work", token)).toEqual(own);
    for (const lane of ["personal", "hub"]) {
      const other = await ask(work, `/console/report?lane=${lane}`, token);
      expect([other.status, other.body.error]).toEqual([403, "wrong_lane"]);
      expect(JSON.stringify(other.body)).not.toContain("secret");
    }
  });

  it("needs a live turn, and no project console gets the lane's", async () => {
    expect((await ask(work, "/console/report")).status).toBe(401);
    const token = await consoleTurn(work);
    await env.DB.prepare("UPDATE consoles SET project_id = 'p-x' WHERE lane = 'work' AND terminal = 1").run();
    try {
      expect((await ask(work, "/console/report", token)).body.error).toBe("wrong_project");
    } finally {
      await env.DB.prepare("UPDATE consoles SET project_id = NULL WHERE lane = 'work' AND terminal = 1").run();
    }
  });

  it("covers at least the last 24 hours, or since the console's last daily report, and moves no marker", async () => {
    const now = Date.now();
    await job("d-20", now, { title: "20 hours", state: "done", closed: now - 20 * HOUR });
    await job("d-40", now, { title: "40 hours", state: "done", closed: now - 40 * HOUR });
    const token = await consoleTurn(work);
    const text = async () => (await ask(work, "/console/report", token)).body.text!;
    expect(await text()).toContain("20 hours");
    expect(await text()).not.toContain("40 hours");
    await marker("work", now - HOUR);
    expect(await text()).toContain("20 hours");
    await env.DB.prepare("DELETE FROM kv WHERE key = 'report:work'").run();
    await marker("work", now - 48 * HOUR);
    const before = await markers();
    expect(await text()).toContain("40 hours");
    expect(await markers()).toEqual(before);
  });

  it("says so when the lane has nothing to report", async () => {
    await env.DB.prepare("DELETE FROM jobs WHERE lane = 'work'").run();
    expect((await ask(work, "/console/report", await consoleTurn(work))).body.text).toBe("Status of the work lane\n\nNothing to report.");
  });
});

describe("GET /concierge/lanes/:lane/report", () => {
  it("gives each lane's own report, counted from the Concierge's marker", async () => {
    const now = Date.now();
    await job("d-40", now, { title: "40 hours", state: "done", closed: now - 40 * HOUR });
    await marker("work", now - 48 * HOUR);
    const token = await conciergeToken(hub);
    for (const lane of ["personal", "work", "hub"]) {
      const { status, body } = await ask(hub, `/concierge/lanes/${lane}/report`, token);
      expect([status, body]).toEqual([200, { lane, text: `Status of the ${lane} lane\n\nRunning\nGeneral\n- The ${lane} secret (being built)` }]);
    }
    await marker("concierge", now - 48 * HOUR);
    expect((await ask(hub, "/concierge/lanes/work/report", token)).body.text).toContain("40 hours");
  });

  it("only in a turn a verified owner started", async () => {
    const path = "/concierge/lanes/work/report";
    expect((await ask(hub, path, await consoleTurn(hub))).status).toBe(401);
    expect((await ask(work, path, await consoleTurn(work))).status).toBe(401);
    const token = await conciergeToken(hub);
    await env.DB.prepare("UPDATE consoles SET turn_kind = 'event' WHERE lane = 'concierge'").run();
    expect((await ask(hub, path, token)).body.error).toBe("not_owner");
  });

  it("a relayed turn of a lane console reads its own lane only", async () => {
    const token = await relayedTurn(work, hub);
    expect((await ask(work, "/console/report", token)).body.lane).toBe("work");
    expect((await ask(work, "/console/report?lane=hub", token)).status).toBe(403);
  });
});
