import { json, notFound } from "../http";
import { listNotifications } from "../notify";
import type { Route } from "../router";
import { isoTime, oneOf, onlyKeys } from "../validate";
import { personalOnly } from "./settings";

export const notificationRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/notifications$/,
    bases: ["device", "person"],
    handler: async (c) => {
      personalOnly(c, "push and notifications");
      const q = c.url.searchParams;
      onlyKeys(Object.fromEntries(q), ["since", "state"]);
      const since = q.has("since") ? isoTime(q.get("since")!.replace(" ", "+"), "since") : null;
      const state = q.has("state") ? oneOf(q.get("state"), "state", ["queued", "held", "sent", "failed"] as const) : null;
      return json(await listNotifications(c.env, { since, state }));
    },
  },
  {
    method: "GET",
    pattern: /^\/notifications\/([^/]+)$/,
    bases: ["device", "person"],
    handler: async (c) => {
      personalOnly(c, "push and notifications");
      const [n] = await listNotifications(c.env, { id: c.params[0] });
      if (!n) throw notFound("no such notification");
      return json(n);
    },
  },
];
