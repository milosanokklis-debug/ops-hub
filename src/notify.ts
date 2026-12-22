/**
 * The notification outbox (contract v2 Notification). A loop queues a row with a unique dedupe_key, so nothing is
 * sent twice; the tick delivers queued rows (and held rows whose hold_until has passed) through FCM.
 */
import { parseServiceAccount, sendData, type PushTarget } from "./fcm";
import { LINK_TTL_SEC, signLink, type LinkAction } from "./links";
import type { ConsoleKey, Lane } from "./auth";
import { iso } from "./time";

export type Kind = "summary" | "progress" | "checkin" | "warning" | "proposal" | "offline" | "dead" | "console" | "helpmee";
export interface ActionSpec { label: string; a: LinkAction; p?: string }
export interface NewNotification { kind: Kind; dedupe_key: string; title: string; body: string; actions?: ActionSpec[]; items?: { task_id: string; title: string }[]; hold_until?: string | null; link?: string | null }

export const PROGRESS_ACTIONS: { label: string; a: LinkAction }[] = [
  { label: "Done", a: "done" },
  { label: "Partly", a: "partly" },
  { label: "Not started", a: "not_started" },
];

const MAX_TRIES = 5;
const MAX_DATA_BYTES = 3500;
const STALE_MS = 24 * 3_600_000;

/**
 * v3.88 per-lane content of a push: FCM is a third party, so a work-lane push carries a title and no text. A link is a
 * website path the tap opens. The Concierge speaks for every lane, work included, so its push carries no text either.
 */
const LANE_TITLE: Record<ConsoleKey, string> = { personal: "Personal", hub: "Hub", work: "Work", concierge: "Concierge" };
const excerpt = (lane: ConsoleKey, md: string) =>
  lane === "work" || lane === "concierge" ? "" : md.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^\s*[#>]+\s*/gm, "").replace(/[*`~]/g, "").replace(/\s+/g, " ").trim().slice(0, 140);
export const consoleNotice = (lane: ConsoleKey, text: string) => lane === "concierge"
  ? { title: "Concierge replied", body: excerpt(lane, text), link: "/ops/work-mode/concierge" }
  : { title: `${LANE_TITLE[lane]} console replied`, body: excerpt(lane, text), link: "/ops/voice" };
const IMAGE_TAIL = /(\s*\[image:[^\]]*\])+\s*$/;
export const helpmeeNotice = (lane: Lane, jobId: string, reason: string) =>
  ({ title: `${LANE_TITLE[lane]} job needs you`, body: excerpt(lane, reason.replace(IMAGE_TAIL, "")), link: `/ops/jobs/${encodeURIComponent(jobId)}` });

/**
 * Statements that queue `n` (nothing when its dedupe_key exists) with its items and one event. `guard` is an SQL
 * condition (with its binds) the insert also needs, e.g. that a row written earlier in the batch exists.
 */
export function enqueue(db: D1Database, n: NewNotification, nowMs: number, guard = "1", gb: unknown[] = []): D1PreparedStatement[] {
  const id = crypto.randomUUID();
  const at = iso(nowMs);
  return [
    db.prepare(
      `INSERT INTO notifications (id, kind, dedupe_key, title, body, actions, state, hold_until, link, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
       ON CONFLICT (dedupe_key) DO NOTHING`,
    ).bind(id, n.kind, n.dedupe_key, n.title, n.body, JSON.stringify(n.actions ?? []), n.hold_until ? "held" : "queued", n.hold_until ?? null, n.link ?? null, at, ...gb),
    ...(n.items ?? []).map((i) =>
      db.prepare("INSERT INTO notification_items (notification_id, task_id, title) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM notifications WHERE id = ?)").bind(id, i.task_id, i.title, id),
    ),
    db.prepare("INSERT INTO events (at, actor, type, subject_id, data) SELECT ?, 'hub', 'notification.queued', id, json_object('kind', kind) FROM notifications WHERE id = ?").bind(at, id),
  ];
}

interface Row { id: string; kind: Kind; dedupe_key: string; title: string; body: string; actions: string; state: string; hold_until: string | null; created_at: string; sent_at: string | null; last_error: string | null; attempts: number; link: string | null }
interface ItemRow { notification_id: string; task_id: string; title: string; answer: string | null; rolled_at: string | null }

const baseUrl = (env: Env) => (env.PUBLIC_BASE_URL || "https://hub.example.com").replace(/\/+$/, "");

async function link(env: Env, n: string, a: LinkAction, exp: number, target: { t?: string; p?: string }): Promise<string> {
  if (!env.LINK_SECRET) return "";
  return `${baseUrl(env)}/p/a/${await signLink(env.LINK_SECRET, { n, a, ...target, e: exp })}`;
}

/** Notifications as the contract returns them, with signed action urls (empty when LINK_SECRET is unset). */
export async function render(env: Env, rows: Row[]) {
  if (rows.length === 0) return [];
  const { results: items } = await env.DB.prepare("SELECT * FROM notification_items WHERE notification_id IN (SELECT value FROM json_each(?)) ORDER BY rowid")
    .bind(JSON.stringify(rows.map((r) => r.id))).all<ItemRow>();
  return Promise.all(
    rows.map(async (r) => {
      const exp = Math.floor(Date.parse(r.created_at) / 1000) + LINK_TTL_SEC;
      const specs = JSON.parse(r.actions) as ActionSpec[];
      const own = items.filter((i) => i.notification_id === r.id);
      return {
        id: r.id, kind: r.kind, dedupe_key: r.dedupe_key, title: r.title, body: r.body,
        actions: await Promise.all(specs.map(async (s) => ({ label: s.label, url: await link(env, r.id, s.a, exp, { p: s.p }) }))),
        items: await Promise.all(
          own.map(async (i) => ({
            task_id: i.task_id,
            title: i.title,
            actions: await Promise.all(PROGRESS_ACTIONS.map(async (s) => ({ label: s.label, url: await link(env, r.id, s.a, exp, { t: i.task_id }) }))),
          })),
        ),
        state: r.state, hold_until: r.hold_until, created_at: r.created_at, sent_at: r.sent_at, last_error: r.last_error, link: r.link,
      };
    }),
  );
}

export async function listNotifications(env: Env, q: { since?: string | null; state?: string | null; id?: string }) {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (q.id) where.push("id = ?"), binds.push(q.id);
  if (q.since) where.push("created_at > ?"), binds.push(q.since);
  if (q.state) where.push("state = ?"), binds.push(q.state);
  const { results } = await env.DB.prepare(`SELECT * FROM notifications ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at, id LIMIT 200`)
    .bind(...binds).all<Row>();
  return render(env, results);
}

/** FCM data: every value a string; items dropped (items_truncated) when the message would pass the size cap. */
function fcmData(n: Awaited<ReturnType<typeof render>>[number]): Record<string, string> {
  const data: Record<string, string> = { notification_id: n.id, kind: n.kind, title: n.title, body: n.body, actions: JSON.stringify(n.actions), items: JSON.stringify(n.items) };
  if (n.link) data.link = n.link;
  if (new TextEncoder().encode(JSON.stringify(data)).length > MAX_DATA_BYTES) {
    data.items = "[]";
    data.items_truncated = "true";
  }
  return data;
}

/** Delivers due notifications. Without a channel they stay queued with last_error set; failures retry up to 5 times. */
export async function deliver(env: Env, nowMs: number): Promise<void> {
  const db = env.DB;
  const now = iso(nowMs);
  await db.prepare("UPDATE notifications SET state = 'failed' WHERE state IN ('queued', 'held') AND last_error IS NOT NULL AND created_at < ?").bind(iso(nowMs - STALE_MS)).run();
  const { results } = await db.prepare(
    "SELECT * FROM notifications WHERE state = 'queued' OR (state = 'held' AND hold_until <= ?) ORDER BY created_at, id LIMIT 20",
  ).bind(now).all<Row>();
  if (results.length === 0) return;
  const ids = JSON.stringify(results.map((r) => r.id));
  const park = (err: string) => db.prepare("UPDATE notifications SET last_error = ? WHERE id IN (SELECT value FROM json_each(?))").bind(err, ids).run();
  const sa = parseServiceAccount(env.FCM_SERVICE_ACCOUNT);
  if (!sa) return void (await park("no_channel"));
  if (!env.LINK_SECRET) return void (await park("no_link_secret"));
  const tokens = (await db.prepare("SELECT token, platform FROM push_tokens ORDER BY created_at").all<PushTarget>()).results;
  if (tokens.length === 0) return void (await park("no_tokens"));
  for (const n of await render(env, results)) {
    let res: string[];
    try {
      res = await sendData(sa, tokens, fcmData(n), nowMs);
    } catch (e) {
      res = tokens.map(() => `error:${e instanceof Error ? e.message : "send"}`);
    }
    const gone = tokens.filter((_, i) => res[i] === "unregistered").map((t) => t.token);
    const stmts: D1PreparedStatement[] = gone.map((t) => db.prepare("DELETE FROM push_tokens WHERE token = ?").bind(t));
    if (res.includes("ok")) {
      stmts.push(
        db.prepare("UPDATE notifications SET state = 'sent', sent_at = ?, last_error = NULL WHERE id = ?").bind(now, n.id),
        db.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', 'notification.sent', ?, ?)").bind(now, n.id, JSON.stringify({ tokens: res.filter((x) => x === "ok").length })),
      );
    } else {
      const err = res.find((x) => x !== "unregistered") ?? "unregistered";
      stmts.push(
        // Back off 5, 10, 15, 20 minutes between tries (held until then), so a short outage does not fail it.
        db.prepare(
          `UPDATE notifications SET attempts = attempts + 1, last_error = ?,
             state = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'held' END,
             hold_until = strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || ((attempts + 1) * 5) || ' minutes')
           WHERE id = ?`,
        ).bind(err, MAX_TRIES, now, n.id),
        db.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', 'notification.failed', ?, ?)").bind(now, n.id, JSON.stringify({ error: err })),
      );
    }
    await db.batch(stmts);
  }
}
