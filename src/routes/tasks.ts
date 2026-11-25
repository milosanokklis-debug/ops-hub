import { json } from "../http";
import type { Route } from "../router";

/** Minimal list; filters, upsert and patch arrive with the tasks step. */
export const taskRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/tasks$/,
    bases: ["device", "person"],
    handler: async (c) => {
      const lane = c.caller.lane;
      const { results } = lane
        ? await c.env.DB.prepare("SELECT * FROM tasks WHERE lane = ?").bind(lane).all()
        : await c.env.DB.prepare("SELECT * FROM tasks").all();
      return json(results);
    },
  },
];
