/** Morning summary (contract v2.9): Today, Canvas, Important email. Personal lane only; fixed wording. */
import { sendEmail } from "../email";
import { eventDirect } from "../events";
import { enqueue } from "../notify";
import { loadSettings, type Settings } from "../settings";
import { hhmm, iso, localDate, when } from "../time";
import { claimRun, dueDate, releaseRun } from "./daily";

const H = 3_600_000;

async function staleLine(db: D1Database, s: Settings, source: string, label: string, nowMs: number): Promise<string | null> {
  const r = await db.prepare("SELECT last_seen_at FROM intake_seen WHERE source = ?").bind(source).first<{ last_seen_at: string }>();
  if (!r) return `- No ${label} data yet.`;
  const hours = Math.floor((nowMs - Date.parse(r.last_seen_at)) / H);
  return hours >= s.intake_stale_hours ? `- ${label} data is ${hours} hours old.` : null;
}

export async function buildSummary(db: D1Database, s: Settings, nowMs: number): Promise<string> {
  const tz = s.timezone;
  const today = localDate(nowMs, tz);
  const win = [iso(nowMs - 36 * H), iso(nowMs + 36 * H)];
  const [blocks, events, canvas, email] = await db.batch([
    db.prepare("SELECT start_at, end_at, title FROM blocks WHERE lane = 'personal' AND job_id IS NULL AND start_at >= ? AND start_at < ?").bind(...win),
    db.prepare("SELECT start_at, end_at, title FROM calendar_events WHERE start_at >= ? AND start_at < ?").bind(...win),
    db.prepare(
      `SELECT title, due_at FROM tasks WHERE source = 'canvas' AND lane = 'personal' AND status IN ('open', 'in_progress')
         AND due_at IS NOT NULL AND due_at < ? ORDER BY due_at, id LIMIT 50`,
    ).bind(iso(nowMs + 7 * 24 * H)),
    db.prepare("SELECT title FROM tasks WHERE kind = 'email' AND important = 1 AND lane = 'personal' AND status IN ('open', 'in_progress') ORDER BY updated_at DESC, id LIMIT 50"),
  ]);
  type Span = { start_at: string; end_at: string; title: string };
  const sched = [...(blocks.results as Span[]), ...(events.results as Span[])]
    .filter((x) => localDate(Date.parse(x.start_at), tz) === today)
    .sort((a, b) => a.start_at.localeCompare(b.start_at));
  const lines = ["Today"];
  lines.push(...(sched.length ? sched.map((x) => `- ${hhmm(Date.parse(x.start_at), tz)}–${hhmm(Date.parse(x.end_at), tz)} ${x.title}`) : ["- Nothing scheduled"]));
  lines.push("Canvas");
  const c = canvas.results as { title: string; due_at: string }[];
  lines.push(...(c.length ? c.map((t) => `- ${t.title}, due ${when(Date.parse(t.due_at), tz)}`) : ["- Nothing due this week"]));
  const cs = await staleLine(db, s, "canvas", "Canvas", nowMs);
  if (cs) lines.push(cs);
  lines.push("Important email");
  const e = email.results as { title: string }[];
  lines.push(...(e.length ? e.map((t) => `- ${t.title}`) : ["- None"]));
  const gs = await staleLine(db, s, "gmail", "Gmail", nowMs);
  if (gs) lines.push(gs);
  return lines.join("\n");
}

export async function morningSummary(env: Env, nowMs: number): Promise<void> {
  const db = env.DB;
  const s = await loadSettings(db);
  const date = dueDate(s, s.summary_time, nowMs);
  if (!date || !(await claimRun(db, `summary:${date}`, iso(nowMs)))) return;
  try {
    await runSummary(env, db, s, date, nowMs);
  } catch (e) {
    // A failed run does not use up the day: the next tick tries again.
    await releaseRun(db, `summary:${date}`);
    throw e;
  }
}

async function runSummary(env: Env, db: D1Database, s: Settings, date: string, nowMs: number): Promise<void> {
  const body = await buildSummary(db, s, nowMs);
  const title = "Morning summary";
  await db.batch(enqueue(db, { kind: "summary", dedupe_key: `summary:${date}@${iso(nowMs)}`, title, body }, nowMs));
  const r = await sendEmail(env, s.email_to, `${title} ${date}`, body, nowMs);
  const type = r === "sent" ? "email.sent" : r.startsWith("skipped") ? "email.skipped" : "email.failed";
  await eventDirect(db, `summary:${date}`, { at: iso(nowMs), actor: "hub", type }, { result: r }).run();
}
