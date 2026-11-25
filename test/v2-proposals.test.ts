import { describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall } from "./helpers";

describe("proposals", () => {
  it("AC-5.1 a created proposal is pending and listed by state", async () => {
    const d = await makeDevice("personal");
    const r = await deviceCall(d, "POST", "/proposals", { kind: "move", title: "Move Study to 15:00", detail: { event_id: "e1", start_at: "2026-11-26T20:00:00Z" } });
    expect(r.status).toBe(201);
    const p = (await r.json()) as Record<string, unknown>;
    expect(p).toMatchObject({ kind: "move", title: "Move Study to 15:00", detail: { event_id: "e1", start_at: "2026-11-26T20:00:00Z" }, state: "pending", created_by: `device:${d.id}`, decided_at: null, decided_by: null });
    expect(typeof p.id).toBe("string");
    expect(typeof p.created_at).toBe("string");
    const pend = (await (await personCall("GET", "/proposals?state=pending")).json()) as { id: string; state: string }[];
    expect(pend.some((x) => x.id === p.id)).toBe(true);
    expect(pend.every((x) => x.state === "pending")).toBe(true);
    const r2 = await personCall("POST", "/proposals", { kind: "add", title: "Add gym" });
    expect(((await r2.json()) as { detail: unknown }).detail).toEqual({});
    expect(await countRows("events", "type = 'proposal.created' AND subject_id = ?", p.id)).toBe(1);
    for (const bad of [{ kind: "teleport", title: "x" }, { kind: "add" }, { kind: "add", title: "x", detail: [1] }, { kind: "add", title: "x", extra: 1 }])
      expect((await personCall("POST", "/proposals", bad)).status).toBe(422);
    expect((await personCall("GET", "/proposals?state=maybe")).status).toBe(422);
  });

  it("AC-5.2 deciding sets state and decided_at; a second decision is 409", async () => {
    const p = (await (await personCall("POST", "/proposals", { kind: "delete", title: "Drop late block" })).json()) as { id: string };
    const r = await personCall("POST", `/proposals/${p.id}/decide`, { decision: "approve" });
    expect(r.status).toBe(200);
    const got = (await r.json()) as { state: string; decided_at: string | null; decided_by: string | null };
    expect(got.state).toBe("approved");
    expect(typeof got.decided_at).toBe("string");
    expect(got.decided_by).toBe("person:owner@example.edu");
    expect((await personCall("POST", `/proposals/${p.id}/decide`, { decision: "reject" })).status).toBe(409);
    const q = (await (await personCall("POST", "/proposals", { kind: "add", title: "Add nap" })).json()) as { id: string };
    expect(((await (await personCall("POST", `/proposals/${q.id}/decide`, { decision: "reject" })).json()) as { state: string }).state).toBe("rejected");
    expect((await personCall("POST", `/proposals/nope/decide`, { decision: "reject" })).status).toBe(404);
    expect((await personCall("POST", `/proposals/${q.id}/decide`, { decision: "perhaps" })).status).toBe(422);
    const d = await makeDevice("personal");
    expect((await deviceCall(d, "POST", `/proposals/${q.id}/decide`, { decision: "approve" })).status).toBe(404);
    expect(await countRows("events", "type = 'proposal.decided' AND subject_id = ?", p.id)).toBe(1);
  });
});
