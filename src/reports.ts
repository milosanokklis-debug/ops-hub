/** Contract v3.120: a lane's status report. Code gathers the facts and writes the text, so a report costs no model. */
import type { ConsoleKey, Lane } from "./auth";
import { BOARD, BY_MANAGER, CLOSED, CLOSED_AT, OPEN, STATE_SINCE } from "./routes/boards";
import { loadSettings } from "./settings";
import { iso, when } from "./time";
import { LANES } from "./validate";

/** A lane's report stays under this many characters, and the Concierge's of every lane under ALL_LANES_MAX. */
export const LANE_MAX = 3000;
export const ALL_LANES_MAX = 6000;
/** One lane's part of a report of every lane, with the blank line between two parts. */
export const LANE_SHARE = ALL_LANES_MAX / LANES.length - 2;
export const DAY_MS = 86_400_000;
/** A part shows this many items, then how many more there are. */
const SHOWN = 5;
/** A report counts at most this many finished jobs. */
const FINISHED_MAX = 50;
/** A failed job that no section waits for is open work this long; nothing marks it as settled later. */
const FAILED_DAYS = 7;
/** A manager's entry on a stuck job is looked up in this many of its board's newest ones. */
const ENTRIES = 50;

interface Item { id: string; board: string; title: string; since: string }
interface NeedItem extends Item { kind: "question" | "helpmee" | "approval"; text: string }
interface RunningItem extends Item { state: string }
interface StuckItem extends Item { kind: "failed" | "dead" | "stalled" | "devops"; text: string; pm: string | null }
export interface LaneFacts { lane: Lane; since: number; needs: NeedItem[]; finished: Item[]; running: RunningItem[]; stuck: StuckItem[] }

const DOING: Record<string, string> = {
  claimed: "being built", running: "being built", building: "being built", qualifying: "being planned", needs_answers: "being planned",
  questions: "waiting for an answer from its helper", review: "in review",
};
const TROUBLE = { failed: "It failed", dead: "It stopped after several tries", stalled: "It stalled", devops: "It is blocked" };

const byAge = (a: Item, b: Item) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id);
const JOB = `j.id, COALESCE(j.project_id, j.standing_board) AS board_id, j.title`;

/** SQL on jobs j: a cancelled job is stored as failed with this note, and keeps its flags. */
const NOT_CANCELLED = "(j.state != 'failed' OR COALESCE(j.note, '') NOT LIKE 'cancelled%')";

/** What the report of `lane` says at `now`; finished jobs count from `since`. Every query names the lane. */
export async function gatherFacts(db: D1Database, lane: Lane, since: number, now: number): Promise<LaneFacts> {
  type Row = { id: string; board_id: string; title: string; since: string };
  const [boards, asks, open, flags, failed, done] = await db.batch([
    db.prepare("SELECT id, title AS name, state FROM projects WHERE lane = ?1 UNION ALL SELECT id, name, NULL FROM standing_boards WHERE lane = ?1").bind(lane),
    // CROSS JOIN: read from the few open ones, not from every job of the lane.
    db.prepare(
      `SELECT 'question' AS kind, ${JOB}, substr(q.text, 1, 1000) AS text, q.asked_at AS since FROM questions q CROSS JOIN jobs j
         WHERE q.answer IS NULL AND q.audience = 'owner' AND j.id = q.job_id AND j.lane = ?1 AND ${NOT_CANCELLED}
       UNION ALL SELECT 'helpmee', ${JOB}, substr(f.reason, 1, 1000), f.set_at FROM job_flags f CROSS JOIN jobs j
         WHERE f.cleared_at IS NULL AND f.kind = 'helpmee' AND j.id = f.job_id AND j.lane = ?1 AND ${NOT_CANCELLED}`,
    ).bind(lane),
    db.prepare(`SELECT id, ${BOARD} AS board_id, title, state, ${STATE_SINCE} AS since FROM jobs WHERE lane = ? AND ${OPEN}`).bind(lane),
    // Only the open jobs' flags are read, not every flag a closed job kept.
    db.prepare(
      `SELECT f.job_id, f.kind, substr(f.reason, 1, 1000) AS reason, f.set_at FROM (SELECT id FROM jobs WHERE lane = ? AND ${OPEN}) j CROSS JOIN job_flags f
       WHERE f.job_id = j.id AND f.cleared_at IS NULL AND f.kind IN ('stalled', 'devops') ORDER BY f.set_at`,
    ).bind(lane),
    // A failed section job is open work while its section still names it; any other one for FAILED_DAYS.
    db.prepare(
      `SELECT ${JOB}, j.state, substr(j.note, 1, 1000) AS text, COALESCE(j.closed_at, j.updated_at) AS since FROM projects p JOIN project_sections s ON s.project_id = p.id JOIN jobs j ON j.id = s.job_id
       WHERE p.lane = ?1 AND p.state IN ('planning', 'active') AND s.skipped_at IS NULL AND j.state IN ('failed', 'dead') AND ${NOT_CANCELLED}
       UNION ALL
       SELECT ${JOB}, j.state, substr(j.note, 1, 1000), COALESCE(j.closed_at, j.updated_at)
       FROM (SELECT id FROM projects WHERE lane = ?1 AND state IN ('planning', 'active') UNION ALL SELECT id FROM standing_boards WHERE lane = ?1) b
       CROSS JOIN jobs j INDEXED BY jobs_board_closed
       WHERE COALESCE(j.project_id, j.standing_board) = +b.id AND (j.state = 'done') = 0 AND j.${CLOSED} AND COALESCE(j.closed_at, '') >= ?2
         AND j.project_role IS NOT 'section' AND ${NOT_CANCELLED}`,
    ).bind(lane, iso(now - FAILED_DAYS * DAY_MS)),
    db.prepare(
      `SELECT id, ${BOARD} AS board_id, title, closed_at AS since FROM jobs WHERE lane = ? AND state IN ('done', 'failed') AND state = 'done' AND ${CLOSED_AT} >= ? AND ${CLOSED_AT} < ?
       ORDER BY ${CLOSED_AT} DESC, id DESC LIMIT ${FINISHED_MAX + 1}`,
    ).bind(lane, iso(since), iso(now)),
  ]);
  const board = new Map((boards.results as { id: string; name: string; state: string | null }[]).map((b) => [b.id, b]));
  const item = (r: Row): Item => ({ id: r.id, board: board.get(r.board_id)?.name ?? "Other", title: r.title, since: r.since });

  const openJobs = open.results as (Row & { state: string })[];
  const waits = [
    ...(asks.results as (Row & { kind: NeedItem["kind"]; text: string })[]).map((r): NeedItem => ({ ...item(r), kind: r.kind, text: r.text })),
    ...openJobs.filter((j) => j.state === "awaiting_approval").map((j): NeedItem => ({ ...item(j), kind: "approval", text: "" })),
  ].sort(byAge);
  // An owner question raises a HELPMEE too: one line a job, its question first.
  const needs = [...new Map([...waits.filter((n) => n.kind !== "question"), ...waits.filter((n) => n.kind === "question").reverse()].map((n) => [n.id, n])).values()].sort(byAge);
  const waiting = new Set(needs.map((n) => n.id));

  const flagOf = new Map((flags.results as { job_id: string; kind: "stalled" | "devops"; reason: string; set_at: string }[]).map((f) => [f.job_id, f]));
  const left = openJobs.filter((j) => !waiting.has(j.id));
  const troubled: (Row & { kind: StuckItem["kind"]; text: string })[] = [
    ...left.flatMap((j) => {
      const f = flagOf.get(j.id);
      return f && board.get(j.board_id)?.state !== "paused" ? [{ ...j, kind: f.kind, text: f.reason, since: f.set_at }] : [];
    }),
    ...(failed.results as (Row & { state: "failed" | "dead"; text: string | null })[]).filter((j) => !waiting.has(j.id)).map((j) => ({ ...j, kind: j.state, text: j.text ?? "" })),
  ].sort((a, b) => byAge({ ...b, board: "" }, { ...a, board: "" }));
  const pm = await managerEntries(db, troubled.slice(0, SHOWN), (id) => board.get(id)?.state != null);
  return {
    lane, since, needs,
    finished: (done.results as Row[]).map(item),
    running: left.filter((j) => j.state in DOING && !flagOf.has(j.id)).map((j) => ({ ...item(j), state: j.state })).sort(byAge),
    stuck: troubled.map((j) => ({ ...item(j), kind: j.kind, text: j.text, pm: pm.get(j.id) ?? null })),
  };
}

/** The newest entry of its board's manager on each of `jobs`, by job id. */
async function managerEntries(db: D1Database, jobs: { id: string; board_id: string }[], isProject: (id: string) => boolean): Promise<Map<string, string>> {
  const boards = [...new Set(jobs.map((j) => j.board_id))];
  if (boards.length === 0) return new Map();
  const read = await db.batch(boards.map((id) => db.prepare(
    isProject(id)
      ? `SELECT job_id, substr(text, 1, 1000) AS text FROM project_changes WHERE project_id = ? AND ${BY_MANAGER} ORDER BY seq DESC LIMIT ${ENTRIES}`
      : `SELECT job_id, substr(text, 1, 1000) AS text FROM board_entries WHERE board_id = ? AND kind = 'log' AND reply_to IS NULL AND ${BY_MANAGER} ORDER BY seq DESC LIMIT ${ENTRIES}`,
  ).bind(id)));
  const entries = read.flatMap((r) => r.results as { job_id: string | null; text: string }[]);
  return new Map(jobs.flatMap((j) => {
    const e = entries.find((x) => x.job_id === j.id);
    return e ? [[j.id, e.text.slice("manager:".length)] as const] : [];
  }));
}

export const isEmpty = (f: LaneFacts) => f.needs.length + f.finished.length + f.running.length + f.stuck.length === 0;

/**
 * A hash of what the owner would read again: no time, no age and no finished job, which is always news since the last
 * report and drops out of the next one.
 */
export async function fingerprint(all: LaneFacts[]): Promise<string> {
  const facts = all.map((f) => [
    f.lane,
    f.needs.map((n) => [n.id, n.kind, n.text]),
    f.running.map((r) => [r.id, r.state]),
    f.stuck.map((s) => [s.id, s.kind, s.text, s.pm]),
  ].map((x) => (Array.isArray(x) ? x.map((y) => JSON.stringify(y)).sort() : x)));
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(facts)));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Text of an agent or the owner as one line without job ids, at most `max` characters. */
function line(text: string, max: number): string {
  const t = text.replace(/\s*\(?(\bjob )?\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b\)?/gi, "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
const sentence = (t: string) => (/[.!?…]$/.test(t) ? t : `${t}.`);

/** How much a report shows: items a part, characters of a title and of any other text; the first that fits is taken. */
const SIZES = [[SHOWN, 80, 160], [SHOWN, 60, 100], [4, 50, 80], [3, 40, 60], [2, 40, 40], [1, 30, 30]] as const;

/** The report in plain words, under `max` characters. */
export function writeReport(f: LaneFacts, timezone: string, max = LANE_MAX): string {
  const head = `Status of the ${f.lane} lane`;
  if (isEmpty(f)) return `${head}\n\nNothing to report.`;
  let out = "";
  for (const [items, title, text] of SIZES) {
    const part = <T extends Item>(heading: string, all: T[], write: (x: T) => string): string[] => {
      if (all.length === 0) return [];
      const shown = all.slice(0, items);
      const rest = all.length - items;
      return ["", heading, ...[...new Set(shown.map((x) => x.board))].flatMap((name) => [line(name, title), ...shown.filter((x) => x.board === name).map((x) => `- ${write(x)}`)]),
        ...(rest > 0 ? [`- and ${all.length > FINISHED_MAX && heading.startsWith("Finished") ? "over " : ""}${rest} more`] : [])];
    };
    const need = (n: NeedItem) => ({
      question: () => `It asks: ${sentence(line(n.text, text))} To do: give your answer in this console.`,
      helpmee: () => `It needs help: ${sentence(line(n.text, text))} To do: do this or decide, then tell this console.`,
      approval: () => "Its plan is ready. To do: approve or reject it in this console.",
    })[n.kind]();
    out = [
      head,
      ...part("Needs you", f.needs, (n) => `${sentence(line(n.title, title))} ${need(n)}`),
      ...part(`Finished since ${when(f.since, timezone)}`, f.finished, (x) => line(x.title, title)),
      ...part("Running", f.running, (x) => `${line(x.title, title)} (${DOING[x.state]})`),
      ...part("Stuck", f.stuck, (x) => {
        const why = line(x.text, text);
        return `${sentence(line(x.title, title))} ${sentence(why ? `${TROUBLE[x.kind]}: ${why}` : TROUBLE[x.kind])} PM: ${x.pm ? line(x.pm, text) : "no PM action logged yet"}`;
      }),
    ].join("\n");
    if (out.length < max) break;
  }
  return out;
}

/** What a console's last daily report left behind: the fingerprint of its facts, and when it was made. */
export interface LastReport { hash: string; at: string }
export const lastReportKey = (console: ConsoleKey) => `report:${console}`;
export async function lastReport(db: D1Database, console: ConsoleKey): Promise<LastReport | null> {
  const row = await db.prepare("SELECT value FROM kv WHERE key = ?").bind(lastReportKey(console)).first<{ value: string }>();
  return row && (JSON.parse(row.value) as LastReport);
}

/** The report of `lane` that `console` asked for: at least the last 24 hours, and the daily report's marker stays. */
export async function requestedReport(db: D1Database, lane: Lane, console: ConsoleKey, now: number): Promise<{ lane: Lane; text: string }> {
  const [last, settings] = [await lastReport(db, console), await loadSettings(db)];
  const dayAgo = now - DAY_MS;
  const facts = await gatherFacts(db, lane, last ? Math.min(Date.parse(last.at), dayAgo) : dayAgo, now);
  return { lane, text: writeReport(facts, settings.timezone, console === "concierge" ? LANE_SHARE : LANE_MAX) };
}
