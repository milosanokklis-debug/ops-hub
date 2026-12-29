import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Lane } from "../src/auth";
import { ALL_LANES_MAX, fingerprint, gatherFacts, isEmpty, LANE_MAX, writeReport } from "../src/reports";
import { boardEntry, clearLanes, flag, HOUR, job, project, projectEntry, question, section } from "./report-helpers";

const db = env.DB;
const NOW = Date.parse("2026-12-10T13:00:00.000Z");
const DAY = 24 * HOUR;
const facts = (lane: Lane = "work", since = NOW - DAY) => gatherFacts(db, lane, since, NOW);
const report = async (lane: Lane = "work", max?: number) => writeReport(await facts(lane), "America/New_York", max);
/** The lines of one part of a report, its heading left out. */
const part = (text: string, heading: string) => {
  const lines = text.split("\n");
  const from = lines.findIndex((l) => l.startsWith(heading));
  if (from < 0) return null;
  const end = lines.findIndex((l, i) => i > from && l === "");
  return lines.slice(from + 1, end < 0 ? undefined : end).join("\n");
};

beforeEach(clearLanes);

describe("a lane's status report", () => {
  it("has the four parts in order, grouped, with the question, the action and the PM's entry", async () => {
    await project("p-a", "Alpha");
    await project("p-b", "Beta");
    await job("wait", NOW, { project: "p-a", title: "Pick a colour" });
    await question("wait", "Blue or green?", NOW);
    await flag("wait", "helpmee", "Blue or green?", NOW);
    await job("done", NOW, { project: "p-b", title: "Add the login", state: "done", closed: NOW - HOUR });
    await job("run", NOW, { title: "Tidy the logs" });
    await job("stuck", NOW, { project: "p-b", title: "Send the mail", state: "failed", note: "the key is missing", closed: NOW - 3 * HOUR });
    await projectEntry("p-b", "stuck", "manager: retry: gave it the key");
    await projectEntry("p-b", "done", "manager: note: about another job");
    expect(await report()).toBe([
      "Status of the work lane",
      "",
      "Needs you",
      "Alpha",
      "- Pick a colour. It asks: Blue or green? To do: give your answer in this console.",
      "",
      "Finished since Wed 9 Dec 08:00",
      "Beta",
      "- Add the login",
      "",
      "Running",
      "General",
      "- Tidy the logs (being built)",
      "",
      "Stuck",
      "Beta",
      "- Send the mail. It failed: the key is missing. PM: retry: gave it the key",
    ].join("\n"));
  });

  it("an empty lane has nothing to report, and another lane's jobs never appear", async () => {
    await project("p-h", "Hidden", "active", "hub");
    await job("h-run", NOW, { lane: "hub", project: "p-h" });
    await job("h-ask", NOW, { lane: "hub", project: "p-h" });
    await question("h-ask", "secret?", NOW);
    await job("h-help", NOW, { lane: "hub", state: "done", closed: NOW - HOUR });
    await flag("h-help", "helpmee", "help", NOW);
    await job("h-dead", NOW, { lane: "hub", state: "dead", closed: NOW - HOUR });
    expect(isEmpty(await facts())).toBe(true);
    expect(await report()).toBe("Status of the work lane\n\nNothing to report.");
    expect(isEmpty(await facts("hub"))).toBe(false);
    await job("w-run", NOW, { title: "Mine" });
    expect(await report()).toBe("Status of the work lane\n\nRunning\nGeneral\n- Mine (being built)");
  });

  it("what needs the owner: a question, a HELPMEE and a plan to approve, each once, and only there", async () => {
    await job("ask", NOW, { title: "Ask" });
    await question("ask", "Which one?", NOW);
    await flag("ask", "stalled", "no output", NOW);
    await job("help", NOW, { title: "Help", state: "dead", note: "x", closed: NOW - HOUR });
    await flag("help", "helpmee", "Sign in again", NOW);
    await job("plan", NOW, { title: "Plan", state: "awaiting_approval" });
    await job("steven", NOW, { title: "Asked its helper" });
    await question("steven", "how?", NOW, "steven");
    const text = await report();
    expect(part(text, "Needs you")).toBe([
      "General",
      "- Plan. Its plan is ready. To do: approve or reject it in this console.",
      "- Ask. It asks: Which one? To do: give your answer in this console.",
      "- Help. It needs help: Sign in again. To do: do this or decide, then tell this console.",
    ].join("\n"));
    expect(part(text, "Running")).toBe("General\n- Asked its helper (being built)");
    expect(part(text, "Stuck")).toBeNull();
  });

  it("stuck: failed or dead open work and active stalled or devops flags, with 'no PM action logged yet'", async () => {
    await project("p-a", "Alpha");
    await job("dead", NOW, { title: "Dead", state: "dead", closed: NOW - HOUR / 2 });
    await boardEntry("general-work", "dead", "manager: note: first");
    await boardEntry("general-work", "dead", "manager: restart: second (job 0d9f0e9c-3b0a-4b90-bace-0b4e43e118ed)");
    await job("ci", NOW, { title: "Red checks", state: "review" });
    await flag("ci", "devops", "CI is red", NOW);
    await job("old", NOW, { title: "Old section", project: "p-a", role: "section", state: "failed", closed: NOW - 30 * DAY });
    await section("p-a", "s1", "old");
    const text = await report();
    expect(part(text, "Stuck")).toBe([
      "General",
      "- Dead. It stopped after several tries. PM: restart: second",
      "- Red checks. It is blocked: CI is red. PM: no PM action logged yet",
      "Alpha",
      "- Old section. It failed. PM: no PM action logged yet",
    ].join("\n"));
    expect(part(text, "Running")).toBeNull();
  });

  it("cancelled, paused, scheduled, skipped, replaced and long closed jobs are not stuck", async () => {
    await project("p-p", "Paused", "paused");
    await project("p-d", "Over", "done");
    await project("p-a", "Alpha");
    await job("cancelled", NOW, { state: "failed", note: "cancelled: no", closed: NOW - HOUR });
    await flag("cancelled", "stalled", "old flag", NOW);
    await job("paused", NOW, { project: "p-p", state: "failed", closed: NOW - HOUR });
    await job("paused-flag", NOW, { project: "p-p", state: "review" });
    await flag("paused-flag", "stalled", "x", NOW);
    await job("over", NOW, { project: "p-d", state: "dead", closed: NOW - HOUR });
    await job("scheduled", NOW, { state: "draft", start: "2027-01-01T00:00:00.000Z" });
    await job("skipped", NOW, { project: "p-a", role: "section", state: "failed", closed: NOW - HOUR });
    await section("p-a", "s1", "skipped", "2026-12-01");
    await job("replaced", NOW, { project: "p-a", role: "section", state: "failed", closed: NOW - HOUR });
    await job("long-ago", NOW, { state: "failed", closed: NOW - 8 * DAY });
    await job("fixed", NOW, { state: "building" });
    await flag("fixed", "devops", "x", NOW, "2026-12-10");
    const f = await facts();
    expect(f.stuck).toEqual([]);
    expect(f.running.map((x) => x.id).sort()).toEqual(["fixed"]);
  });

  it("a cancelled job asks for nothing, though its HELPMEE stays set; one of a job that ended does", async () => {
    await job("gone", NOW, { title: "Gone", state: "failed", note: "cancelled: not needed", closed: NOW - HOUR });
    await flag("gone", "helpmee", "x", NOW);
    await question("gone", "Which?", NOW);
    await job("ended", NOW, { title: "Ended", state: "done", closed: NOW - 60 * HOUR });
    await flag("ended", "helpmee", "Sign in", NOW);
    expect((await facts()).needs.map((n) => n.id)).toEqual(["ended"]);
  });

  it("an approved job that no Builder took yet is running work", async () => {
    await job("next", NOW, { title: "Next", state: "approved" });
    expect(await report()).toBe("Status of the work lane\n\nRunning\nGeneral\n- Next (approved, waiting to be built)");
  });

  it("a short job id in a text is left out too", async () => {
    await job("s", NOW, { title: "S", state: "dead", closed: NOW - HOUR });
    await boardEntry("general-work", "s", "manager: note: waits for job 8cbd278a, then (job 0d9f0e9c) goes on");
    expect(part(await report(), "Stuck")).toContain("PM: note: waits for, then goes on");
  });

  it("finished counts from `since` up to now", async () => {
    await job("before", NOW, { state: "done", closed: NOW - DAY - 1 });
    await job("first", NOW, { state: "done", closed: NOW - DAY });
    await job("after", NOW, { state: "done", closed: NOW });
    expect((await facts()).finished.map((x) => x.id)).toEqual(["first"]);
    expect((await facts("work", NOW - 2 * DAY)).finished.map((x) => x.id)).toEqual(["first", "before"]);
  });

  it("shows 5 items a part, then how many more, and stays under its limit with long texts on one line", async () => {
    const long = `line one\n\nNeeds you\n${"word ".repeat(400)}`;
    for (let i = 0; i < 7; i++) {
      await project(`p-${i}`, `${long} ${i}`);
      await job(`n-${i}`, NOW, { project: `p-${i}`, title: `${i} ${long}` });
      await question(`n-${i}`, long, NOW);
      await job(`s-${i}`, NOW, { project: `p-${i}`, title: `${i} ${long}`, state: "dead", note: long, closed: NOW - HOUR });
      await projectEntry(`p-${i}`, `s-${i}`, `manager: note: ${long}`);
      await job(`r-${i}`, NOW, { project: `p-${i}`, title: `${i} ${long}` });
      await job(`d-${i}`, NOW, { project: `p-${i}`, title: `${i} ${long}`, state: "done", closed: NOW - HOUR });
    }
    const text = await report();
    expect(text.length).toBeLessThan(LANE_MAX);
    expect(LANE_MAX).toBe(3000);
    expect(text.split("\n").filter((l) => l === "Needs you")).toHaveLength(1);
    const heads = ["Needs you", "Finished", "Running", "Stuck"].map((h) => text.indexOf(`\n${h}`));
    expect(heads).toEqual([...heads].sort((a, b) => a - b));
    expect(heads).not.toContain(-1);
    expect(text).toMatch(/- and \d+ more/);
    const third = await report("work", ALL_LANES_MAX / 3 - 2);
    expect(third.length).toBeLessThan(ALL_LANES_MAX / 3);
    expect(third).toContain("Stuck");
  });

  it("5 items a part when they fit, and a count of the rest", async () => {
    for (let i = 0; i < 7; i++) await job(`r-${i}`, NOW, { title: `Run ${i}`, since: NOW - (9 - i) * HOUR });
    expect(part(await report(), "Running")).toBe(["General", ...[0, 1, 2, 3, 4].map((i) => `- Run ${i} (being built)`), "- and 2 more"].join("\n"));
  });
});

describe("the fingerprint of the facts", () => {
  it("is the same later, whatever finished, and differs when something else changed", async () => {
    await job("run", NOW, { title: "Run" });
    await job("dead", NOW, { state: "dead", closed: NOW - HOUR });
    const print = async (now = NOW) => fingerprint([await gatherFacts(db, "work", now - DAY, now)]);
    const first = await print();
    expect(await print(NOW + 5 * HOUR)).toBe(first);
    await job("done", NOW, { state: "done", closed: NOW - HOUR });
    expect(await print()).toBe(first);
    await boardEntry("general-work", "dead", "manager: note: looked at it");
    const second = await print();
    expect(second).not.toBe(first);
    await db.prepare("UPDATE jobs SET state = 'review' WHERE id = 'run'").run();
    expect(await print()).not.toBe(second);
  });

  it("is the same when a job moves on to a state the report words the same", async () => {
    await job("run", NOW, { state: "claimed" });
    const print = async () => fingerprint([await gatherFacts(db, "work", NOW - DAY, NOW)]);
    const first = await print();
    await db.prepare("UPDATE jobs SET state = 'building' WHERE id = 'run'").run();
    expect(await print()).toBe(first);
  });
});
