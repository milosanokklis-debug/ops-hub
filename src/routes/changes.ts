/** v3.43: GET /changes?since=<seq>: the change stamp, one kv row. */
import { changeSeq } from "../changes";
import { json } from "../http";
import type { Route } from "../router";
import { badBody } from "../validate";

export const changeRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/changes$/,
    bases: ["device", "person"],
    handler: async (c) => {
      const raw = c.url.searchParams.get("since");
      if (raw !== null && !/^-?\d{1,15}$/.test(raw)) throw badBody("since must be an integer");
      const seq = await changeSeq(c.env.DB);
      return json({ seq, changed: raw === null || Number(raw) !== seq });
    },
  },
];
