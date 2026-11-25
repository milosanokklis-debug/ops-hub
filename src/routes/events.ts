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
      const type = c.url.searchParams.get("type");
      const where: string[] = [];
      const binds: unknown[] = [];
      if (since !== null) {
        if (/^\d+$/.test(since)) where.push("id > ?"), binds.push(Number(since));
        else where.push("at > ?"), binds.push(isoTime(since.replace(" ", "+"), "since"));
      }
      if (type !== null) where.push("type = ?"), binds.push(type);
      const sql = `SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id LIMIT ${LIMIT}`;
      const { results } = await c.env.DB.prepare(sql).bind(...binds).all<EventRow>();
      return json(results.map((e) => ({ id: e.id, at: e.at, actor: e.actor, type: e.type, subject_id: e.subject_id, data: JSON.parse(e.data) })));
    },
  },
];
