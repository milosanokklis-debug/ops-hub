import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { statusReports } from "../src/loops/report";
import { hubLoops } from "../src/tick";
import { conciergeToken, consoleCall, resetConsoles } from "./console-helpers";
import { countRows, makeDevice, personCall } from "./helpers";
import { boardEntry, clearLanes, flag, HOUR, job } from "./report-helpers";

/** Contract v3.120: the daily report. 13:05 UTC is 08:05 in the default time zone, New York. */
const NOW = Date.parse("2026-12-10T13:05:00Z");
const DAY = 24 * HOUR;
const MIN = 60_000;
interface Sent { lane: string; terminal: number; role: string; kind: string; body: { text: string; report?: boolean; turn_id?: string } }
const sent = async (lane?: string): Promise<Sent[]> =>
  (await env.DB.prepare("SELECT lane, terminal, role, kind, body FROM console_messages WHERE ?1 IS NULL OR lane = ?1 ORDER BY seq").bind(lane ?? null).all<Record<string, string>>())
    .results.map((m) => ({ ...m, body: JSON.parse(m.body) }) as unknown as Sent);
const tick = (now: number) => hubLoops(env, now, () => {}).find(([n]) => n === "report")![1]();
const times = (t: Record<string, string | null>) =>
  personCall("PUT", "/settings", { report_times: { personal: null, work: null, hub: null, concierge: null, ...t } });
const onlyWork = () => times({ work: "08:00" });

beforeEach(async () => {
  await clearLanes();
  await resetConsoles();
});

describe("the daily status report", () => {
  it("puts one message in terminal 1 when it is due, wakes no turn and sends no push", async () => {
    await onlyWork();
    await job("w", NOW, { title: "Build it" });
    await tick(NOW - 10 * MIN);
    expect(await sent()).toEqual([]);
    await tick(NOW);
    await tick(NOW + 5 * MIN);
    expect(await sent()).toEqual([
      { lane: "work", terminal: 1, role: "console", kind: "text", body: { text: "Status of the work lane\n\nRunning\nGeneral\n- Build it (being built)", report: true } },
    ]);
    const d = await makeDevice("work");
    expect(await (await consoleCall(d, "GET", "/console/pending")).json()).toMatchObject({ state: "idle", turn: null });
    expect((await consoleCall(d, "POST", "/console/claim", {})).status).toBe(204);
    expect(await countRows("notifications")).toBe(0);
  });

  it("runs only every fifth minute", async () => {
    await onlyWork();
    await job("w", NOW);
    await tick(NOW + MIN);
    expect(await sent()).toEqual([]);
  });

  it("the day after, nothing is sent unless something changed", async () => {
    await onlyWork();
    await job("w", NOW, { title: "Build it" });
    await tick(NOW);
    await tick(NOW + DAY);
    expect(await sent()).toHaveLength(1);
    await flag("w", "devops", "CI is red", NOW);
    await tick(NOW + 2 * DAY);
    await tick(NOW + 3 * DAY);
    expect(await sent()).toHaveLength(2);
    await boardEntry("general-work", "w", "manager: retry: asked again");
    await tick(NOW + 4 * DAY);
    expect((await sent()).map((m) => m.body.text.split("PM: ")[1])).toEqual([undefined, "no PM action logged yet", "retry: asked again"]);
  });

  it("finished jobs count from the last report, on a day without one too, and each is told once", async () => {
    await onlyWork();
    await job("w", NOW, { title: "Goes on" });
    await tick(NOW);
    await tick(NOW + DAY);
    await job("done", NOW, { title: "Ready", state: "done", closed: NOW + HOUR });
    await tick(NOW + 2 * DAY);
    await tick(NOW + 3 * DAY);
    const texts = (await sent()).map((m) => m.body.text);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain("- Ready");
  });

  it("nothing for a console that is off or a lane with nothing to report, and the next news still comes", async () => {
    await times({ hub: "08:00" });
    await job("w", NOW);
    await tick(NOW);
    expect(await sent()).toEqual([]);
    await job("h", NOW, { lane: "hub", title: "New" });
    await tick(NOW + DAY);
    expect((await sent()).map((m) => m.lane)).toEqual(["hub"]);
  });

  it("a lane that went quiet and then has the same work again is news", async () => {
    await onlyWork();
    await job("w", NOW);
    await tick(NOW);
    await env.DB.prepare("UPDATE jobs SET state = 'draft'").run();
    await tick(NOW + DAY);
    await env.DB.prepare("UPDATE jobs SET state = 'building'").run();
    await tick(NOW + 2 * DAY);
    expect(await sent()).toHaveLength(2);
  });

  it.each([
    ["a turn is held", `turn_id = 't', turn_expires_at = '${new Date(NOW + 20 * MIN).toISOString()}'`],
    ["an owner message waits", "owner_waiting_at = '2026-12-10'"],
  ])("waits for the next run while %s", async (_what, busy) => {
    await onlyWork();
    await job("w", NOW);
    await env.DB.prepare(`UPDATE consoles SET ${busy} WHERE lane = 'work'`).run();
    await tick(NOW);
    expect(await sent()).toEqual([]);
    await resetConsoles();
    await tick(NOW + 5 * MIN);
    expect(await sent()).toHaveLength(1);
  });

  it("a turn that starts while the report is written puts it off, not away", async () => {
    await onlyWork();
    await job("w", NOW);
    const db = new Proxy(env.DB, {
      get(t, p) {
        if (p === "batch") return async (stmts: D1PreparedStatement[]) => {
          const read = await t.batch(stmts);
          await t.prepare("UPDATE consoles SET owner_waiting_at = '2026-12-10' WHERE lane = 'work'").run();
          return read;
        };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    await statusReports(db, NOW);
    expect(await sent()).toEqual([]);
    expect(await countRows("kv", "key LIKE 'report:%'")).toBe(0);
    await resetConsoles();
    await tick(NOW + 5 * MIN);
    expect(await sent()).toHaveLength(1);
  });

  it("one console's failure does not stop the others, and it is tried again", async () => {
    await times({ personal: "08:00", work: "08:00" });
    await job("p", NOW, { lane: "personal" });
    await job("w", NOW);
    await env.DB.prepare("INSERT INTO kv (key, value) VALUES ('report:personal', 'broken')").run();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await tick(NOW);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
    expect((await sent()).map((m) => m.lane)).toEqual(["work"]);
    await env.DB.prepare("DELETE FROM kv WHERE key = 'report:personal'").run();
    await tick(NOW + 5 * MIN);
    expect((await sent()).map((m) => m.lane)).toEqual(["work", "personal"]);
  });

  it("the Concierge's has every lane, quiet ones too, under 6,000 characters", async () => {
    await times({ concierge: "08:00" });
    for (let i = 0; i < 8; i++) {
      for (const lane of ["personal", "work"]) {
        await job(`${lane}-${i}`, NOW, { lane, title: `${lane} ${"long title ".repeat(20)}` });
        await flag(`${lane}-${i}`, "devops", "reason ".repeat(100), NOW);
      }
    }
    await tick(NOW);
    const [m, ...more] = await sent();
    expect(more).toEqual([]);
    expect(m).toMatchObject({ lane: "concierge", terminal: 1, body: { report: true } });
    expect(m.body.text.match(/^Status of the \w+ lane$/gm)).toEqual(["personal", "work", "hub"].map((l) => `Status of the ${l} lane`));
    expect(m.body.text).toContain("Status of the hub lane\n\nNothing to report.");
    expect(m.body.text.length).toBeLessThan(6000);
  });

  it("a time in the day's last minutes is still met by a run every five minutes", async () => {
    await times({ work: "23:58" });
    await job("w", NOW);
    for (let t = Date.parse("2026-12-11T04:45:00Z"); t <= Date.parse("2026-12-11T05:10:00Z"); t += 5 * MIN) await tick(t);
    expect(await sent()).toHaveLength(1);
  });

  it("the Concierge's wait for a lane's reply skips a report; the owner's chat shows it", async () => {
    await onlyWork();
    await job("w", NOW);
    await tick(NOW);
    await env.DB.prepare("INSERT INTO console_messages (lane, terminal, role, kind, body, created_at) VALUES ('work', 1, 'console', 'text', '{\"text\":\"My reply\"}', '2026-12-10')").run();
    const hub = await makeDevice("hub");
    const read = async (r: Response) => ((await r.json()) as { messages: Sent[] }).messages.map((m) => m.body.report ?? m.body.text);
    expect(await read(await consoleCall(hub, "GET", "/concierge/lanes/work/console?after=0", undefined, await conciergeToken(hub)))).toEqual(["My reply"]);
    expect(JSON.stringify(await (await personCall("GET", "/consoles/work/messages?after=0")).json())).toContain('"report":true');
  });
});
