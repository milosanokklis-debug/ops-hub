import { describe, expect, it } from "vitest";
import { HttpError } from "../src/http";
import { validateAgentBody } from "../src/pc-agents";

const EMAIL = {
  senders_include: [], senders_exclude: [], labels: [], subject_keywords: [], keywords: [],
  importance_rule: "# What makes an email important\n\nScheduling a meeting.", lookback_days: 7, max_threads: 500, reply_window_days: 30,
  context_notes: "", context_links: [],
};
const SCHEDULE = { days: [], times: ["06:00", "12:00"] };

function refused(agent: string, settings: unknown, schedule: unknown = SCHEDULE): HttpError {
  try {
    validateAgentBody(agent, settings, schedule, false);
  } catch (e) {
    expect(e).toBeInstanceOf(HttpError);
    return e as HttpError;
  }
  throw new Error("expected a refusal");
}

describe("pc agent settings validation (step 1)", () => {
  it("a valid email body passes and comes back unchanged", () => {
    expect(validateAgentBody("email", EMAIL, SCHEDULE, false)).toEqual({ settings: EMAIL, schedule: SCHEDULE, paused: false });
  });

  it("valid scholarships and canvas bodies pass", () => {
    const sch = { criteria: "Junior, CS major", keywords: ["computer science"], sites_include: ["fastweb.com"], sites_exclude: [], min_award_usd: 500, context_notes: "", context_links: ["https://example.edu/profile"] };
    expect(validateAgentBody("scholarships", sch, { days: ["mon"], times: ["07:00"] }, true).paused).toBe(true);
    expect(validateAgentBody("canvas", { canvas_url: "https://champlain.instructure.com", context_notes: "" }, { days: [], times: ["05:30"] }, false).settings)
      .toEqual({ canvas_url: "https://champlain.instructure.com", context_notes: "" });
  });

  it("refuses a key named like a secret, naming the field", () => {
    const e = refused("email", { ...EMAIL, token: "x" });
    expect(e.status).toBe(422);
    expect(e.field).toBe("settings.token");
  });

  it("refuses a credential-looking value without echoing it", () => {
    const secret = "ya29.a0AfH6SMBx3kQ9zZ";
    const e = refused("email", { ...EMAIL, keywords: ["exam", secret] });
    expect(e.status).toBe(422);
    expect(e.field).toBe("settings.keywords[1]");
    expect(e.detail).not.toContain(secret);
    expect(e.message).not.toContain(secret);
  });

  it.each([
    ["ghp_abcdefghijklmnop"], ["sk-ant-123456"], ["xoxb-1234"], ["-----BEGIN PRIVATE KEY-----"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"], ["notes 0123456789abcdef0123456789abcdef0 end"],
    ["refresh 1//0gLk3Rx-9aB_cD2eF-gH7iJ_kL8mN-oP9qR"], ["GOCSPX-Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9"],
    ["github_pat_11ABCDEFG0abcdefghijkl"], ["glpat-abcdefghij1234567890"],
    ["key q7Zk2+Lm9/Xw4Rt8Yp1Nv/6Hs3Jd0Fb5Gc/Ke7Wu2Ma=="], ["base64url Zk2-Lm9_Xw4Rt8Yp1Nv_6Hs3Jd0Fb5Gc-Ke7Wu2Ma"],
  ])("refuses the secret shape %s in context notes", (v) => {
    const e = refused("email", { ...EMAIL, context_notes: v });
    expect(e.field).toBe("settings.context_notes");
    expect(e.detail).not.toContain(v);
  });

  it("refuses a link or a noted link carrying a credential run", () => {
    const sch = { criteria: "x", keywords: [], sites_include: [], sites_exclude: [], min_award_usd: 0, context_notes: "", context_links: [] as string[] };
    const link = "https://school.instructure.com/feeds/calendars/user_Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3.ics";
    expect(refused("scholarships", { ...sch, context_links: [link] }).field).toBe("settings.context_links[0]");
    const e = refused("scholarships", { ...sch, context_notes: `feed ${link}` });
    expect(e.field).toBe("settings.context_notes");
    expect(e.detail).not.toContain(link);
  });

  it("links and plain notes with dated paths pass", () => {
    const sch = {
      criteria: "Junior, CS major; see https://example.org/scholarships/2026-undergrad-awards-list and apply by 2027-03-01",
      keywords: ["computer science"], sites_include: ["scholarships-2026-vermont-state-colleges.org"], sites_exclude: [], min_award_usd: 500,
      context_notes: "Profile: https://www.vsac.org/scholarships",
      context_links: ["https://example.org/scholarships/2026-undergrad-awards-list", "https://www.vsac.org/scholarships/apply?year=2026"],
    };
    expect(validateAgentBody("scholarships", sch, { days: ["mon"], times: ["07:00"] }, false).settings).toEqual(sch);
  });

  it("refuses an hour past 23", () => {
    const e = refused("email", EMAIL, { days: [], times: ["25:00"] });
    expect(e.status).toBe(422);
    expect(e.field).toBe("schedule.times[0]");
  });

  it("refuses an unknown day", () => {
    expect(refused("email", EMAIL, { days: ["funday"], times: ["06:00"] }).field).toBe("schedule.days[0]");
  });

  it("refuses a time with a newline (no unit-file injection)", () => {
    expect(refused("email", EMAIL, { days: [], times: ["06:00\nExecStart=x"] }).field).toBe("schedule.times[0]");
  });

  it("refuses no times and more than six", () => {
    expect(refused("email", EMAIL, { days: [], times: [] }).field).toBe("schedule.times");
    expect(refused("email", EMAIL, { days: [], times: ["01:00", "02:00", "03:00", "04:00", "05:00", "06:00", "07:00"] }).field).toBe("schedule.times");
  });

  it("refuses 51 senders", () => {
    const e = refused("email", { ...EMAIL, senders_include: Array.from({ length: 51 }, (_, i) => `a${i}@school.edu`) });
    expect(e.field).toBe("settings.senders_include");
  });

  it("refuses an item over 200 characters and a rule over 8000", () => {
    expect(refused("email", { ...EMAIL, keywords: ["x ".repeat(101)] }).field).toBe("settings.keywords[0]");
    expect(refused("email", { ...EMAIL, importance_rule: "word ".repeat(1601) }).field).toBe("settings.importance_rule");
  });

  it("refuses unknown keys, a missing key, and an unknown agent", () => {
    expect(refused("email", { ...EMAIL, colour: "red" }).field).toBe("settings.colour");
    const { lookback_days: _, ...missing } = EMAIL;
    expect(refused("email", missing).field).toBe("settings.lookback_days");
    expect(refused("slides", {}).field).toBe("agent");
    expect(refused("email", EMAIL, { days: [], times: ["06:00"], every: 1 }).field).toBe("schedule.every");
  });

  it("refuses numbers out of range", () => {
    expect(refused("email", { ...EMAIL, lookback_days: 31 }).field).toBe("settings.lookback_days");
    expect(refused("email", { ...EMAIL, max_threads: 5 }).field).toBe("settings.max_threads");
    expect(refused("email", { ...EMAIL, reply_window_days: 91 }).field).toBe("settings.reply_window_days");
  });

  it("refuses links that are not https, more than 20 links, and notes over 4000", () => {
    expect(refused("email", { ...EMAIL, context_links: ["http://example.edu"] }).field).toBe("settings.context_links[0]");
    expect(refused("email", { ...EMAIL, context_links: Array.from({ length: 21 }, (_, i) => `https://e.edu/${i}`) }).field).toBe("settings.context_links");
    expect(refused("email", { ...EMAIL, context_notes: "note ".repeat(801) }).field).toBe("settings.context_notes");
    expect(refused("canvas", { canvas_url: "http://x.instructure.com", context_notes: "" }, SCHEDULE).field).toBe("settings.canvas_url");
  });

  it("refuses an email address that is not a sender pattern", () => {
    expect(refused("email", { ...EMAIL, senders_include: ["bad sender"] }).field).toBe("settings.senders_include[0]");
  });

  it("puts the field in the 422 body", async () => {
    const { errorResponse } = await import("../src/http");
    const r = errorResponse(refused("email", EMAIL, { days: [], times: ["25:00"] }));
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ error: "bad_body", field: "schedule.times[0]" });
  });
});
