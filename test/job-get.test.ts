import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

let n = 0;
const body = (lane: string) => ({ lane, repo: "owner/get", path: `src/g${++n}`, title: "Build it", prompt: "Add", idempotency_key: `jg-${Date.now()}-${n}`, flow: "v3" });
type Job = { id: string; flags: unknown[] };

describe("GET /jobs/:id", () => {
  it("own lane 200, equal to the list item (with a flag), person sees both lanes", async () => {
    const p = await makeDevice("personal");
    const w = await makeDevice("work");
    const job = (await (await deviceCall(p, "POST", "/jobs", body("personal"))).json()) as Job;
    const wjob = (await (await deviceCall(w, "POST", "/jobs", body("work"))).json()) as Job;
    expect((await deviceCall(p, "POST", `/jobs/${job.id}/flags`, { kind: "stalled", reason: "x" })).status).toBeLessThan(300);
    const r = await deviceCall(p, "GET", `/jobs/${job.id}`);
    expect(r.status).toBe(200);
    const got = (await r.json()) as Job;
    expect(got.flags.length).toBeGreaterThan(0);
    const list = (await (await deviceCall(p, "GET", "/jobs")).json()) as Job[];
    expect(got).toEqual(list.find((j) => j.id === job.id));
    expect((await personCall("GET", `/jobs/${job.id}`)).status).toBe(200);
    expect((await personCall("GET", `/jobs/${wjob.id}`)).status).toBe(200);
  });

  it("26666eca v3.90: a v3 job carries created_at on GET /jobs and GET /jobs/:id", async () => {
    const p = await makeDevice("personal");
    const job = (await (await deviceCall(p, "POST", "/jobs", body("personal"))).json()) as Job & { created_at: string };
    expect(job.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const got = (await (await deviceCall(p, "GET", `/jobs/${job.id}`)).json()) as { created_at: string };
    const list = (await (await deviceCall(p, "GET", "/jobs")).json()) as { id: string; created_at: string }[];
    expect(got.created_at).toBe(job.created_at);
    expect(list.find((j) => j.id === job.id)?.created_at).toBe(job.created_at);
  });

  it("other lane and unknown id are 404 not_found", async () => {
    const p = await makeDevice("personal");
    const w = await makeDevice("work");
    const job = (await (await deviceCall(p, "POST", "/jobs", body("personal"))).json()) as Job;
    const wjob = (await (await deviceCall(w, "POST", "/jobs", body("work"))).json()) as Job;
    const rs = [
      await deviceCall(w, "GET", `/jobs/${job.id}`),
      await deviceCall(p, "GET", `/jobs/${wjob.id}`),
      await deviceCall(p, "GET", `/jobs/${crypto.randomUUID()}`),
      await personCall("GET", `/jobs/${crypto.randomUUID()}`),
    ];
    for (const r of rs) {
      expect(r.status).toBe(404);
      expect(((await r.json()) as { error: string }).error).toBe("not_found");
    }
  });
});
