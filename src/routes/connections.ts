/** Contract v3.66: device connection status. A device reports its own set; no token is ever stored. */
import { connectionItems } from "../connections";
import { json } from "../http";
import { jsonBody, type Route } from "../router";
import { badBody, onlyKeys } from "../validate";

export const connectionRoutes: Route[] = [
  {
    method: "POST",
    pattern: /^\/connections$/,
    bases: ["device"],
    handler: async (c) => {
      const b = jsonBody(c);
      onlyKeys(b, ["connections", "command_id"]);
      const items = connectionItems(b.connections);
      if (b.command_id !== undefined && b.command_id !== null && typeof b.command_id !== "string") throw badBody("command_id must be a string or null");
      const dev = c.caller.deviceId!;
      const at = new Date(c.now).toISOString();
      const db = c.env.DB;
      const res = await db.batch([
        db.prepare("DELETE FROM connections WHERE device_id = ? AND name NOT IN (SELECT value FROM json_each(?))").bind(dev, JSON.stringify(items.map((i) => i.name))),
        ...items.map((i) =>
          db.prepare(
            `INSERT INTO connections (device_id, name, kind, state, detail, last_error, checked_at, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (device_id, name) DO UPDATE SET kind = excluded.kind, state = excluded.state, detail = excluded.detail,
               last_error = excluded.last_error, checked_at = excluded.checked_at,
               changed_at = CASE WHEN connections.state = excluded.state THEN connections.changed_at ELSE excluded.changed_at END`,
          ).bind(dev, i.name, i.kind, i.state, i.detail, i.last_error, i.checked_at, at)),
        ...(typeof b.command_id === "string"
          ? [db.prepare("UPDATE commands SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND device_id = ? AND kind = 'connections' AND state IN ('pending', 'running')")
            .bind(at, JSON.stringify({ connections: items.length }), b.command_id, dev)]
          : []),
      ]);
      return json({ ok: true, received_at: at, command_done: typeof b.command_id === "string" && res[res.length - 1].meta.changes > 0 });
    },
  },
];
