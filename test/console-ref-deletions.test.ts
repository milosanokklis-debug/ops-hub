import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Lane } from "../src/auth";
import { consoleCall, resetConsoles } from "./console-helpers";
import { accessToken, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const REPO = "milosanokklis-debug/ops-controller";
const RELATED = "milosanokklis-debug/personal-planner";
const sha = (c: string) => c.repeat(40);
const REF = "refs/tags/deleted/ops/made-up/2026-12-28";
const SHOWN = { ref: REF, tip: sha("a"), commit: sha("b") };
const FACTS = { others: [], others_total: 0, pull: null, commit_count: 2, commit_date: "2026-12-28T09:00:00.000Z" };
const WORDS = "yes, delete that tag";
const PATH = "/console/ref-deletions";
interface Deletion { id: string; job_id: string; state: string; ref: string; approval: Record<string, unknown> | null }
interface Claim { turn_id: string; token: string; kind: string; messages: { seq: number }[] }

const status = async (r: Response | Promise<Response>) => (await r).status;
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;

async function newJob(d: TestDevice): Promise<string> {
  const j = (await (await personCall("POST", "/jobs", { lane: d.lane, repo: REPO, path: ".", title: "t", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3" })).json()) as { id: string };
  await env.DB.prepare("UPDATE jobs SET state = 'building', claimed_by = ?, related_repos = ?, lease_expires_at = ? WHERE id = ?")
    .bind(d.id, JSON.stringify([RELATED]), new Date(Date.now() + 600_000).toISOString(), j.id).run();
  return j.id;
}
async function file(d: TestDevice, o: Record<string, unknown> = {}): Promise<Deletion> {
  const job = await newJob(d);
  const res = await deviceCall(d, "POST", `/jobs/${job}/branch-repairs`, { kind: "delete", repo: RELATED, ...SHOWN, default_branch: "trunk", ...FACTS, why: "made up for a test", ...o });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Deletion;
}
const say = async (lane: string, text: string, o: Record<string, unknown> = {}, token?: string) =>
  expect(await status(personCall("POST", `/consoles/${lane}/messages`, { text, ...o }, token))).toBe(201);
async function claim(d: TestDevice, body: Record<string, unknown> = {}): Promise<Claim> {
  const r = await consoleCall(d, "POST", "/console/claim", body);
  expect(r.status).toBe(200);
  return (await r.json()) as Claim;
}
/** A live turn of the device's lane console that the owner's typed `text` started. */
async function turn(d: TestDevice, text = WORDS): Promise<Claim> {
  await say(d.lane, text);
  return claim(d);
}
const finish = async (d: TestDevice, t: Claim) => expect(await status(consoleCall(d, "POST", "/console/finish", { outcome: "done" }, t.token))).toBe(200);
const approve = (d: TestDevice, id: string, token?: string, o: Record<string, unknown> = {}) => consoleCall(d, "POST", `${PATH}/${id}/approve`, { ...SHOWN, words: WORDS, ...o }, token);
const read = async (id: string) => (await (await personCall("GET", `/branch-repairs/${id}`)).json()) as Deletion;
const commands = (d: TestDevice) => env.DB.prepare("SELECT COUNT(*) AS n FROM commands WHERE device_id = ?").bind(d.id).first("n");
const claimed = async (d: TestDevice) => ((await (await deviceCall(d, "POST", "/commands/claim")).json()) as { branch_repair: Record<string, unknown> }).branch_repair;
const untouched = async (d: TestDevice, id: string) => expect([await read(id), await commands(d)]).toMatchObject([{ state: "open", approval: null }, 0]);

let hub: TestDevice;
let r: Deletion;
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM branch_repairs").run();
  await resetConsoles();
  await env.DB.prepare("UPDATE consoles SET project_id = NULL WHERE terminal = 1").run();
  hub = await makeDevice("hub");
  r = await file(hub);
});

describe("the owner's approval of a ref deletion through his lane console (v3.112)", () => {
  it("an owner turn approves once, and the approval holds his words, the turn and the message", async () => {
    const t = await turn(hub, `Good.  ${WORDS.replace(" that", "\n that")}!`);
    const res = await approve(hub, r.id, t.token);
    expect(res.status, await res.clone().text()).toBe(200);
    const approval = { via: "console", words: WORDS, terminal: 1, turn_id: t.turn_id, message_seq: t.messages.at(-1)!.seq, at: expect.stringMatching(/^20/) };
    expect(await res.json()).toMatchObject({ id: r.id, state: "running", approval });
    expect((await read(r.id)).approval).toEqual(approval);
    expect(await env.DB.prepare("SELECT decided_by, json_extract(approval, '$.lane') AS lane FROM branch_repairs WHERE id = ?").bind(r.id).first()).toEqual({ decided_by: "console:hub", lane: "hub" });
    expect(await status(approve(hub, r.id, t.token))).toBe(409);
    expect(await commands(hub)).toBe(1);
  });

  it("the asking device claims the same facts as after an approval on the website", async () => {
    expect(await status(approve(hub, r.id, (await turn(hub)).token))).toBe(200);
    const viaConsole = await claimed(hub);
    const other = await makeDevice("hub");
    const onSite = await file(other);
    expect(await status(personCall("POST", `/branch-repairs/${onSite.id}/approve`, SHOWN))).toBe(200);
    const viaSite = await claimed(other);
    const own = { id: 0, job_id: 0, device_name: 0, created_at: 0, updated_at: 0, approval: 0 };
    expect({ ...viaConsole, ...own }).toEqual({ ...viaSite, ...own });
    expect(viaSite.approval).toBeNull();
  });

  it("a secret in his words is not stored, and long words are kept whole", async () => {
    const words = `yes ${"really ".repeat(60)}ghp_${"a1B2".repeat(9)} delete it`;
    expect(await status(approve(hub, r.id, (await turn(hub, words)).token, { words }))).toBe(200);
    const kept = String((await read(r.id)).approval!.words);
    expect(kept).not.toContain("ghp_");
    expect(kept).toMatch(/^yes really .*\[redacted\] delete it$/);
  });

  describe("refused with 403, the request still open and nothing started", () => {
    const refused = async (res: Response, error = "forbidden") => {
      expect(res.status, await res.clone().text()).toBe(403);
      expect(await errorOf(res)).toBe(error);
      await untouched(hub, r.id);
    };

    it("an event turn", async () => {
      const t = await turn(hub);
      await env.DB.prepare("UPDATE consoles SET turn_kind = 'event' WHERE lane = 'hub'").run();
      await refused(await approve(hub, r.id, t.token));
    });
    it.each(["work", "personal"] as Lane[])("the %s lane's console", async (lane) => {
      const d = await makeDevice(lane);
      await refused(await approve(d, r.id, (await turn(d)).token), "wrong_lane");
    });
    it("a project console", async () => {
      const t = await turn(hub);
      await env.DB.prepare("UPDATE consoles SET project_id = 'made-up' WHERE lane = 'hub'").run();
      await refused(await approve(hub, r.id, t.token), "wrong_project");
    });
    it("a live Concierge token", async () => {
      await say("concierge", WORDS);
      await refused(await approve(hub, r.id, (await claim(hub, { console: "concierge" })).token));
    });
    it("a turn started by a message the Concierge sent, also beside one the owner typed", async () => {
      await say("concierge", "go");
      const c = await claim(hub, { console: "concierge" });
      expect(await status(consoleCall(hub, "POST", "/concierge/lanes/hub/console/messages", { text: WORDS }, c.token))).toBe(201);
      await refused(await approve(hub, r.id, (await turn(hub)).token));
    });
    it("a turn whose only owner message was relayed by voice", async () => {
      await say("hub", WORDS, { via: "concierge" });
      const t = await claim(hub);
      expect(t.kind).toBe("owner");
      await refused(await approve(hub, r.id, t.token));
    });
    it("a message from another service token", async () => {
      await say("hub", WORDS, {}, await accessToken({ common_name: "some-agent.access" }));
      await refused(await approve(hub, r.id, (await claim(hub)).token));
    });
    it("a device without a turn token", async () => {
      await turn(hub);
      await refused(await approve(hub, r.id));
    });
    it("an expired token", async () => {
      const t = await turn(hub);
      await env.DB.prepare("UPDATE consoles SET turn_expires_at = '2026-01-01T00:00:00.000Z' WHERE lane = 'hub'").run();
      await refused(await approve(hub, r.id, t.token));
    });
    it("a made-up token, and another device's", async () => {
      const t = await turn(hub);
      await refused(await approve(hub, r.id, "made-up"));
      await refused(await approve(await makeDevice("hub"), r.id, t.token));
    });
    it("a turn claimed before the hub stored where a turn starts", async () => {
      const t = await turn(hub);
      await env.DB.prepare("UPDATE consoles SET turn_from_seq = NULL WHERE lane = 'hub'").run();
      await refused(await approve(hub, r.id, t.token));
    });
    it("words the owner did not type in this turn, or only as part of a longer word", async () => {
      const t = await turn(hub, "what about yesterday?");
      await say("hub", WORDS);
      for (const words of [WORDS, "yes", "What about"]) await refused(await approve(hub, r.id, t.token, { words }));
    });
    it("words from an earlier turn", async () => {
      await finish(hub, await turn(hub));
      await refused(await approve(hub, r.id, (await turn(hub, "and now?")).token));
    });
    it("a request filed after the owner typed the words", async () => {
      const t = await turn(hub);
      await env.DB.prepare("UPDATE branch_repairs SET created_at = ? WHERE id = ?").bind(new Date(Date.now() + 1000).toISOString(), r.id).run();
      await refused(await approve(hub, r.id, t.token));
    });
    it("words typed in another terminal", async () => {
      const t = await turn(hub, "hello");
      await env.DB.prepare("INSERT INTO console_messages (lane, terminal, role, kind, body, created_at, from_owner) VALUES ('hub', 2, 'owner', 'text', ?, 'x', 1)").bind(JSON.stringify({ text: WORDS })).run();
      await env.DB.prepare("UPDATE consoles SET consumed_seq = (SELECT MAX(seq) FROM console_messages) WHERE lane = 'hub'").run();
      await refused(await approve(hub, r.id, t.token));
    });
    it("words that stand only in an event of this turn", async () => {
      await env.DB.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('hub', 'event', 'event', ?, ?)").bind(JSON.stringify({ text: WORDS }), new Date().toISOString()).run();
      const t = await turn(hub, "hello");
      expect(JSON.stringify(t.messages)).toContain(WORDS);
      await refused(await approve(hub, r.id, t.token));
    });
  });

  it("a person and a bad signature have no such route", async () => {
    expect(await status(personCall("POST", `${PATH}/${r.id}/approve`, { ...SHOWN, words: WORDS }))).toBe(404);
    const t = await turn(hub);
    const forged = { ...hub, key: (await makeDevice("hub")).key };
    expect(await status(approve(forged, r.id, t.token))).toBe(401);
    await untouched(hub, r.id);
  });

  it("only exactly what the owner was shown, in a turn that is not stopping, with a full body", async () => {
    const t = await turn(hub, `${WORDS} !`);
    for (const o of [{ ref: "refs/heads/made-up" }, { tip: sha("d") }, { commit: sha("d") }]) expect(await status(approve(hub, r.id, t.token, o)), JSON.stringify(o)).toBe(409);
    for (const o of [{ words: "" }, { words: " \n " }, { words: "!" }, { words: "x".repeat(501) }, { words: undefined }, { words: 7 }, { commit: undefined }, { force: true }])
      expect(await status(approve(hub, r.id, t.token, o)), JSON.stringify(o)).toBe(422);
    await env.DB.prepare("UPDATE consoles SET state = 'stopping' WHERE lane = 'hub'").run();
    expect(await status(approve(hub, r.id, t.token))).toBe(409);
    await untouched(hub, r.id);
  });

  it("a branch move and an unknown request are 404", async () => {
    const t = await turn(hub);
    const job = await newJob(hub);
    const move = (await (await deviceCall(hub, "POST", `/jobs/${job}/branch-repairs`, { repo: RELATED, tip: sha("a"), target: sha("c"), commits: [{ sha: sha("a"), subject: "s" }], why: "w" })).json()) as Deletion;
    expect(await status(approve(hub, move.id, t.token))).toBe(404);
    expect(await status(approve(hub, "made-up", t.token))).toBe(404);
    expect([await read(move.id), await commands(hub)]).toMatchObject([{ state: "open" }, 0]);
  });

  it.each([["approve", SHOWN, 1], ["decline", {}, 0]] as const)("a request the owner already decided on the website (%s) is 409", async (what, body, n) => {
    const t = await turn(hub);
    expect(await status(personCall("POST", `/branch-repairs/${r.id}/${what}`, body))).toBe(200);
    expect(await status(approve(hub, r.id, t.token))).toBe(409);
    expect((await read(r.id)).approval).toBeNull();
    expect(await commands(hub)).toBe(n);
  });

  it("a done job's request is 409", async () => {
    const t = await turn(hub);
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(r.job_id).run();
    const res = await approve(hub, r.id, t.token);
    expect([res.status, await errorOf(res)]).toEqual([409, "job_done"]);
    await untouched(hub, r.id);
  });

  it("two approvals at once, console and website, start one command", async () => {
    const t = await turn(hub);
    const all = await Promise.all([approve(hub, r.id, t.token), approve(hub, r.id, t.token), personCall("POST", `/branch-repairs/${r.id}/approve`, SHOWN)]);
    expect(all.map((x) => x.status).sort()).toEqual([200, 409, 409]);
    expect(await commands(hub)).toBe(1);
  });

  it("a busy device spends nothing", async () => {
    const first = await file(hub, { ref: "refs/heads/made-up-busy" });
    expect(await status(personCall("POST", `/branch-repairs/${first.id}/approve`, { ...SHOWN, ref: "refs/heads/made-up-busy" }))).toBe(200);
    const t = await turn(hub);
    const res = await approve(hub, r.id, t.token);
    expect([res.status, await errorOf(res)]).toEqual([409, "busy"]);
    expect(await read(r.id)).toMatchObject({ state: "open", approval: null });
  });
});

describe("the lane's open deletions (v3.112)", () => {
  const list = (d: TestDevice, token?: string) => consoleCall(d, "GET", PATH, undefined, token);

  it("any turn of the lane terminal reads them, oldest first, only its own lane's and only open deletions", async () => {
    const work = await makeDevice("work");
    await file(work);
    const second = await file(hub, { ref: "refs/heads/made-up-2" });
    const declined = await file(hub, { ref: "refs/heads/made-up-3" });
    await personCall("POST", `/branch-repairs/${declined.id}/decline`, {});
    const finished = await file(hub, { ref: "refs/heads/made-up-4" });
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(finished.job_id).run();
    await env.DB.prepare("UPDATE branch_repairs SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(r.id).run();
    const t = await turn(hub);
    await env.DB.prepare("UPDATE consoles SET turn_kind = 'event' WHERE lane = 'hub'").run();
    const res = await list(hub, t.token);
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Deletion[];
    expect(rows.map((x) => x.id)).toEqual([r.id, second.id]);
    expect(rows[0]).toEqual(await read(r.id));
  });

  it("at most 20, and nothing without a live lane turn or in a project console", async () => {
    await env.DB.batch(Array.from({ length: 24 }, (_, i) => env.DB.prepare(
      `INSERT INTO branch_repairs (id, job_id, repo, tip, why, device_id, state, created_at, updated_at, kind, ref, commit_sha, facts)
       SELECT id || ?1, job_id, repo, tip, why, device_id, state, created_at, updated_at, kind, ref || ?1, commit_sha, facts FROM branch_repairs WHERE id = ?2`).bind(`-${i}`, r.id)));
    const t = await turn(hub);
    expect(((await (await list(hub, t.token)).json()) as unknown[]).length).toBe(20);
    expect(await status(list(hub))).toBe(401);
    await env.DB.prepare("UPDATE consoles SET project_id = 'made-up' WHERE lane = 'hub'").run();
    expect(await status(list(hub, t.token))).toBe(403);
  });
});
