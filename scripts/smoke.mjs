#!/usr/bin/env node
// Live checks for the deployed hub: the "Done when" list from the brief. See docs/deploy.md.
//
//   npm run build -w packages/client
//   OPS_HUB_ACCESS_CLIENT_ID=... OPS_HUB_ACCESS_CLIENT_SECRET=... node scripts/smoke.mjs [--url https://hub.milovonklis.cc] [--skip-lease]
//
// The two variables are an Access service token allowed by the main Access application; they come from the
// environment only and are never printed. The script registers three throwaway devices (keys kept in memory)
// and creates jobs under repo "smoke/ops-hub". It refuses to run while real work jobs are waiting, because it
// claims from the work lane. Run it only while no work agent is polling the queue. The lease check waits up to 12 minutes for the cron; --skip-lease skips it.
import { deviceClient, generateDeviceKeys, health, HubError, importPrivateKey, personClient, signRequest } from "../packages/client/dist/index.js";

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const url = (flag("--url") ?? process.env.OPS_HUB_URL ?? "https://hub.milovonklis.cc").replace(/\/+$/, "");
const skipLease = args.includes("--skip-lease");
const id = process.env.OPS_HUB_ACCESS_CLIENT_ID;
const secret = process.env.OPS_HUB_ACCESS_CLIENT_SECRET;
if (!id || !secret) {
  console.error("set OPS_HUB_ACCESS_CLIENT_ID and OPS_HUB_ACCESS_CLIENT_SECRET (an Access service token)");
  process.exit(2);
}
const person = personClient({ baseUrl: url, headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } });
const REPO = "smoke/ops-hub";
const run = `${new Date().toISOString().replace(/[:.]/g, "")}-${Math.random().toString(36).slice(2, 6)}`;
let n = 0;

let failed = 0;
async function check(name, fn) {
  try {
    const detail = await fn();
    console.log(`PASS ${name}${detail ? ` (${detail})` : ""}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
async function status(p) { try { await p; return 200; } catch (e) { if (e instanceof HubError) return e.status; throw e; } }

async function device(lane) {
  const keys = await generateDeviceKeys();
  const d = await person.registerDevice({ name: `smoke-${lane}-${run}`, lane, public_key: keys.publicKey });
  return { id: d.id, key: keys.privateKey, c: deviceClient({ baseUrl: url, deviceId: d.id, privateKey: keys.privateKey }) };
}
const newJob = () => person.createJob({ lane: "work", repo: REPO, path: `smoke/${run}/${++n}`, title: "smoke", prompt: "smoke check, no work", idempotency_key: `smoke-${run}-${n}` });
const eventsFor = async (subject) => (await person.listEvents({ since: started })).filter((e) => e.subject_id === subject).length;

const waiting = (await person.listJobs()).filter((j) => j.lane === "work" && j.state === "ready" && j.repo !== REPO);
if (waiting.length) {
  console.error(`refusing to run: ${waiting.length} real work job(s) are ready and the checks claim from the work lane`);
  process.exit(2);
}

await check("1 GET /health returns 200 from the public hostname", async () => assert(await health(url), "health did not return 200"));

const work = await device("work");
const work2 = await device("work");
const personal = await device("personal");

// A failed earlier run can leave smoke jobs in ready; take them out so each check sees only its own jobs.
for (let j = await work.c.claim(); j; j = await work.c.claim()) {
  if (j.repo !== REPO) {
    console.error(`stopping: claimed real job ${j.id}; it returns to ready when its lease expires`);
    process.exit(2);
  }
  await work.c.complete(j.id, { result: "done", note: "smoke cleanup" });
}
const started = new Date(Date.now() - 1000).toISOString();

await check("2 a registered device upserts a task; the repeat makes no second row or event", async () => {
  const t = { source: "manual", source_id: `smoke-${run}`, lane: "work", kind: "personal", title: "smoke task", url: null, due_at: null, estimate_min: null, status: "open", important: false, meta: { smoke: true } };
  const a = await work.c.upsertTask(t);
  const b = await work.c.upsertTask(t);
  assert(a.id === b.id, "the repeat returned another id");
  const rows = (await person.listTasks({ lane: "work" })).filter((x) => x.source === "manual" && x.source_id === t.source_id).length;
  assert(rows === 1, `${rows} rows`);
  const ev = await eventsFor(a.id);
  await work.c.patchTask(a.id, { status: "dropped" }); // keep the smoke task out of planners' lists
  assert(ev === 1, `${ev} events`);
  return `task ${a.id}, 1 row, 1 event`;
});

await check("3 wrong signature, a 2-minute-old timestamp and the other lane's job are refused 401, 401, 403", async () => {
  const key = await importPrivateKey(work.key);
  const sent = async (o) => {
    const path = "/d/v1/jobs";
    const h = await signRequest({ deviceId: work.id, privateKey: key, method: "GET", path, timestamp: o.timestamp });
    if (o.badSig) { // same length, one character changed, so it fails on the signature itself
      const s = h["X-Signature"];
      h["X-Signature"] = s.slice(0, 10) + (s[10] === "A" ? "B" : "A") + s.slice(11);
    }
    return (await fetch(url + path, { headers: h })).status;
  };
  const bad = await sent({ badSig: true });
  const old = await sent({ timestamp: Math.floor(Date.now() / 1000) - 120 });
  const job = await newJob();
  await work.c.claim();
  const lane = await status(personal.c.renew(job.id));
  await work.c.complete(job.id, { result: "done", note: "smoke" });
  assert(bad === 401 && old === 401 && lane === 403, `got ${bad}, ${old}, ${lane}`);
  return `${bad}, ${old}, ${lane}`;
});

await check("4 two devices claiming at the same moment get different jobs, or one gets 204", async () => {
  const [j1, j2] = [await newJob(), await newJob()];
  const [a, b] = await Promise.all([work.c.claim(), work2.c.claim()]);
  assert(a && b && a.id !== b.id, `got ${a?.id} and ${b?.id}`);
  assert(new Set([a.id, b.id]).size === 2 && [a.id, b.id].every((x) => [j1.id, j2.id].includes(x)), "claimed jobs other than the two created");
  await work.c.complete(a.id, { result: "done" });
  await work2.c.complete(b.id, { result: "done" });
  const only = await newJob();
  const rs = await Promise.all([work.c.claim(), work2.c.claim()]);
  const got = rs.filter(Boolean);
  assert(got.length === 1 && got[0].id === only.id, `${got.length} claims succeeded`);
  await (rs[0] ? work : work2).c.complete(only.id, { result: "done" });
  return "two jobs: two different claims; one job: one claim and one 204";
});

await check("6 ask, answer, renew: the answer comes back on renew and the state is running", async () => {
  const job = await newJob();
  await work.c.claim();
  const asked = await work.c.ask(job.id, "smoke question?");
  assert(asked.state === "questions", `state ${asked.state}`);
  await person.answerQuestion(asked.questions[0].id, "smoke answer");
  const r = await work.c.renew(job.id);
  assert(r.state === "running" && r.questions[0].answer === "smoke answer", `state ${r.state}, answer ${r.questions[0]?.answer}`);
  await work.c.complete(job.id, { result: "done" });
  return `job ${job.id}`;
});

await check("5b after three failures the job is dead", async () => {
  const job = await newJob();
  let last;
  for (let i = 0; i < 3; i++) {
    const c = await work.c.claim();
    assert(c?.id === job.id, `claim ${i + 1} got ${c?.id}`);
    last = await work.c.complete(job.id, { result: "failed", note: `smoke failure ${i + 1}` });
  }
  assert(last.state === "dead" && last.attempts === 3, `state ${last.state}, attempts ${last.attempts}`);
  return `job ${job.id} dead at attempts 3`;
});

await check("7 /v1/* without an Access token is refused", async () => {
  const r = await fetch(`${url}/v1/jobs`, { redirect: "manual" });
  const loc = r.headers.get("location") ?? "";
  // Access answers before the Worker: a redirect to the team's sign-in page (or 403), not the Worker's own 401.
  assert((r.status === 302 && loc.includes("cloudflareaccess.com")) || r.status === 403, `status ${r.status} ${loc}`);
  return `status ${r.status}${loc ? ` to ${new URL(loc).host}` : ""}`;
});

if (!skipLease) {
  await check("5a a claimed job never renewed is ready again within 11 minutes with attempts 1", async () => {
    const job = await newJob();
    const c = await work.c.claim();
    assert(c?.id === job.id, "claim failed");
    const start = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 30_000));
      const j = (await person.listJobs()).find((x) => x.id === job.id);
      if (j?.state === "ready") {
        const min = ((Date.now() - start) / 60_000).toFixed(1);
        assert(j.attempts === 1, `attempts ${j.attempts}`);
        await work.c.claim();
        await work.c.complete(job.id, { result: "done", note: "smoke lease check" });
        // 30-second polling adds up to half a minute to the measured time.
        assert(Date.now() - start <= 11.5 * 60_000, `took ${min} min`);
        return `ready after ${min} min, attempts 1`;
      }
      if (Date.now() - start > 12 * 60_000) throw new Error(`still ${j?.state} after 12 min`);
    }
  });
} else console.log("SKIP 5a lease check (--skip-lease)");

console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
