import { expect, it } from "vitest";
import pkg from "../package.json";
import { personClient, type RefDeletion } from "../src/index.js";

const deletion: RefDeletion = {
  id: "x1", kind: "delete", job_id: "j1", repo: "o/r", ref: "refs/heads/a", tip: "a", commit: "b", others: ["refs/pull/7/head"], others_total: 1, pull: null, commit_count: 1,
  commit_date: "2026-12-27T09:00:00.000Z", why: "w", device_name: "pc", state: "done", note: "n", backup_path: "/b/x1.bundle", backup_sha256: "c", deleted_at: "2026-12-28T09:00:00.000Z",
  lost: false, created_at: "2026-12-28T08:00:00.000Z", updated_at: "2026-12-28T09:00:00.000Z",
};

it("v3.111: a ref deletion is read, approved and declined on the branch repair routes", async () => {
  const seen: unknown[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const text = await req.text();
    const path = new URL(req.url).pathname;
    seen.push([req.method, path, text ? JSON.parse(text) : undefined]);
    return Response.json(path.endsWith("/branch-repairs") ? [deletion] : deletion);
  }) as typeof fetch;
  const c = personClient({ baseUrl: "https://hub.example/", fetch: f });
  const [first] = await c.branchRepairs("j1");
  expect(first.kind === "delete" && [first.ref, first.backup_path, first.deleted_at]).toEqual(["refs/heads/a", "/b/x1.bundle", deletion.deleted_at]);
  expect(await c.branchRepair("x1")).toEqual(deletion);
  expect(await c.approveRefDeletion("x1", { ref: "refs/heads/a", tip: "a", commit: "b" })).toEqual(deletion);
  await c.declineBranchRepair("x1");
  expect(seen).toEqual([
    ["GET", "/v1/jobs/j1/branch-repairs", undefined],
    ["GET", "/v1/branch-repairs/x1", undefined],
    ["POST", "/v1/branch-repairs/x1/approve", { ref: "refs/heads/a", tip: "a", commit: "b" }],
    ["POST", "/v1/branch-repairs/x1/decline", {}],
  ]);
  expect(pkg.version).toBe("0.70.0");
});
