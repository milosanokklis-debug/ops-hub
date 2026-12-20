import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceReq, makeDevice, personCall, type TestDevice } from "./helpers";
import { callWith } from "./loop-helpers";

// v3.28: PUT /usage with hit: true emails the owner once per lane per limit period.
interface Sent { to: string; raw: string }
let sent: Sent[] = [];
const MAIL = { send: async (m: Record<string, unknown>) => void sent.push({ to: m.to as string, raw: String(m["EmailMessage::raw"] ?? m.raw) }) } as unknown as SendEmail;
const over = { MAIL, EMAIL_FROM: "hub@example.com" };
const put = async (d: TestDevice, body: unknown, o: Partial<Env> = over) => callWith(await deviceReq(d, "PUT", "/usage", body), o);
const subject = (raw: string) => /^Subject: (.*)$/m.exec(raw)?.[1].trim();
const emailEvents = async (lane: string) =>
  (await env.DB.prepare("SELECT type FROM events WHERE subject_id = ? AND type LIKE 'email.%' ORDER BY id").bind(`usage:${lane}`).all<{ type: string }>()).results.map((r) => r.type);

beforeEach(async () => {
  sent = [];
  await personCall("PUT", "/settings", { email_to: "owner@example.edu" });
  await env.DB.prepare("DELETE FROM usage_state").run();
});

describe("v3.28 usage limit email", () => {
  it("AC-2.1 two hits in one lane send exactly one email naming the lane; a PUT without hit sends none", async () => {
    const d = await makeDevice("personal");
    expect((await put(d, { state: "near_limit", ttl_min: 60 })).status).toBe(200);
    expect(sent).toHaveLength(0);
    expect((await put(d, { state: "near_limit", ttl_min: 60, hit: true })).status).toBe(200);
    expect((await put(d, { state: "near_limit", ttl_min: 60, hit: true })).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("owner@example.edu");
    expect(subject(sent[0].raw)).toContain("personal");
    expect(sent[0].raw).toContain(d.id);
    expect(sent[0].raw).toContain("continue automatically");
    expect(await emailEvents("personal")).toEqual(["email.sent"]);
  });

  it("AC-2.2 another lane gets its own email; a new period after ok emails again", async () => {
    const p = await makeDevice("personal");
    const w = await makeDevice("work");
    await put(p, { state: "near_limit", ttl_min: 60, hit: true });
    await put(w, { state: "near_limit", ttl_min: 60, hit: true });
    expect(sent.map((s) => subject(s.raw))).toEqual([expect.stringContaining("personal"), expect.stringContaining("work")]);
    await put(p, { state: "ok" });
    await put(p, { state: "near_limit", ttl_min: 60, hit: true });
    expect(sent).toHaveLength(3);
  });

  it("a failed send is retried on the next hit in the same period", async () => {
    let calls = 0;
    const flaky = { send: async (m: Record<string, unknown>) => {
      if (++calls === 1) throw new Error("boom");
      sent.push({ to: m.to as string, raw: String(m["EmailMessage::raw"] ?? m.raw) });
    } } as unknown as SendEmail;
    const d = await makeDevice("personal");
    const before = (await emailEvents("personal")).length;
    const body = { state: "near_limit", ttl_min: 60, hit: true };
    expect((await put(d, body, { ...over, MAIL: flaky })).status).toBe(200);
    expect(sent).toHaveLength(0);
    expect((await put(d, body, { ...over, MAIL: flaky })).status).toBe(200);
    expect((await put(d, body, { ...over, MAIL: flaky })).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect((await emailEvents("personal")).slice(before)).toEqual(["email.failed", "email.sent"]);
  });

  it("AC-2.3 hit needs near_limit; no email_to is skipped and logged, never an error", async () => {
    const d = await makeDevice("work");
    expect((await put(d, { state: "ok", hit: true })).status).toBe(422);
    await personCall("PUT", "/settings", { email_to: null });
    expect((await put(d, { state: "near_limit", ttl_min: 60, hit: true })).status).toBe(200);
    expect(sent).toHaveLength(0);
    expect((await emailEvents("work")).at(-1)).toBe("email.skipped");
  });
});
