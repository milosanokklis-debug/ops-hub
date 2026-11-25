import { json } from "../http";
import type { Route } from "../router";
import { isoTime } from "../validate";

interface EventRow { id: number; at: string; actor: string; type: string; subject_id: string; data: string }

const LIMIT = 1000;

export const eventRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/events$/,
    bases: ["person"],
    handler: async (c) => {
      const since = c.url.searchParams.get("since");
      const db = c.env.DB;
      const q =
        since === null
          ? db.prepare(`SELECT * FROM events ORDER BY id LIMIT ${LIMIT}`)
          : /^\d+$/.test(since)
            ? db.prepare(`SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ${LIMIT}`).bind(Number(since))
            : db.prepare(`SELECT * FROM events WHERE at > ? ORDER BY id LIMIT ${LIMIT}`).bind(isoTime(since.replace(" ", "+"), "since"));
      const { results } = await q.all<EventRow>();
      return json(results.map((e) => ({ id: e.id, at: e.at, actor: e.actor, type: e.type, subject_id: e.subject_id, data: JSON.parse(e.data) })));
    },
  },
];
