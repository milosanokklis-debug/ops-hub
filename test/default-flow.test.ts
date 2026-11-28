import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

const body = (over: Record<string, unknown> = {}) => {
  const n = crypto.randomUUID().slice(0, 8);
  return { lane: "work", repo: "owner/name", path: `p/${n}`, title: "T", prompt: "P", idempotency_key: `df-${n}`, ...over };
};

describe("default job flow", () => {
  it("AC-3.1 a job created without flow is a v3 draft", async () => {
    const r = await personCall("POST", "/jobs", body());
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ flow: "v3", state: "draft" });
  });

  it("AC-3.2 flow v1 still creates a ready v1 job", async () => {
    const r = await personCall("POST", "/jobs", body({ flow: "v1" }));
    expect(r.status).toBe(201);
    expect(((await r.json()) as { state: string }).state).toBe("ready");
  });

  it("AC-3.3 a device creating without flow now gets a v3 draft in its lane", async () => {
    const d = await makeDevice("work");
    const r = await deviceCall(d, "POST", "/jobs", body());
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ flow: "v3", state: "draft" });
  });

  it("AC-3.3 a device may not create a v1 job (404)", async () => {
    const d = await makeDevice("work");
    expect((await deviceCall(d, "POST", "/jobs", body({ flow: "v1" }))).status).toBe(404);
  });
});
