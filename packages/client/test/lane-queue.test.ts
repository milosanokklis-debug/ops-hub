import { expect, it } from "vitest";
import pkg from "../package.json";
import { personClient, type LaneQueue } from "../src/index.js";

const queue: LaneQueue = { lane: "work", total: 1, jobs: [{
  id: "j1", title: "T", repo: null, board_id: "general-work", state: "approved", stage: "approved", position: 1,
  priority: 3, queue_priority: 1, queue_restarted: 0, waiting_since: "2026-12-01T10:00:00.000Z",
}] };

it("v3.122: reads a lane's queue; an older hub's 404 reaches the caller", async () => {
  const seen: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push(`${req.method} ${new URL(req.url).pathname}`);
    return seen.length === 1 ? Response.json(queue) : Response.json({ error: "not_found", detail: "no such route" }, { status: 404 });
  }) as typeof fetch;
  const c = personClient({ baseUrl: "https://hub.example/", fetch: f });
  expect(await c.getLaneQueue("work")).toEqual(queue);
  await expect(c.getLaneQueue("hub")).rejects.toMatchObject({ status: 404 });
  expect(seen).toEqual(["GET /v1/lanes/work/queue", "GET /v1/lanes/hub/queue"]);
  expect(pkg.version).toBe("0.70.0");
});
