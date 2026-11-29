import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

interface Proposal { id: string; lane: string; state: string }
const ids = async (r: Response) => ((await r.json()) as Proposal[]).map((p) => p.id);

describe("proposal lanes (v3.13)", () => {
  it("a device's proposal takes its lane; a person's defaults to personal or takes the given lane", async () => {
    const w = await makeDevice("work");
    const p = await makeDevice("personal");
    const rw = await deviceCall(w, "POST", "/proposals", { kind: "add", title: "Work block" });
    expect(rw.status).toBe(201);
    expect(((await rw.json()) as Proposal).lane).toBe("work");
    const rp = await deviceCall(p, "POST", "/proposals", { kind: "add", title: "Gym" });
    expect(((await rp.json()) as Proposal).lane).toBe("personal");
    expect(((await (await personCall("POST", "/proposals", { kind: "add", title: "x" })).json()) as Proposal).lane).toBe("personal");
    expect(((await (await personCall("POST", "/proposals", { kind: "add", title: "x", lane: "work" })).json()) as Proposal).lane).toBe("work");
    expect((await personCall("POST", "/proposals", { kind: "add", title: "x", lane: "other" })).status).toBe(422);
  });

  it("a device sending lane in the body gets 422", async () => {
    const w = await makeDevice("work");
    for (const lane of ["work", "personal"]) {
      const r = await deviceCall(w, "POST", "/proposals", { kind: "add", title: "x", lane });
      expect(r.status).toBe(422);
    }
  });

  it("a device lists only its own lane's proposals, also with ?state=", async () => {
    const w = await makeDevice("work");
    const p = await makeDevice("personal");
    const wp = ((await (await deviceCall(w, "POST", "/proposals", { kind: "add", title: "Work" })).json()) as Proposal).id;
    const pp = ((await (await deviceCall(p, "POST", "/proposals", { kind: "add", title: "Personal" })).json()) as Proposal).id;
    for (const q of ["", "?state=pending"]) {
      const wl = await ids(await deviceCall(w, "GET", `/proposals${q}`));
      expect(wl).toContain(wp);
      expect(wl).not.toContain(pp);
      const pl = await ids(await deviceCall(p, "GET", `/proposals${q}`));
      expect(pl).toContain(pp);
      expect(pl).not.toContain(wp);
    }
    expect((await deviceCall(w, "GET", "/proposals?lane=personal")).status).toBe(422);
  });

  it("a person sees both lanes, filters by ?lane=, and decides a work proposal", async () => {
    const w = await makeDevice("work");
    const wp = ((await (await deviceCall(w, "POST", "/proposals", { kind: "add", title: "Work" })).json()) as Proposal).id;
    const pp = ((await (await personCall("POST", "/proposals", { kind: "add", title: "Personal" })).json()) as Proposal).id;
    const all = await ids(await personCall("GET", "/proposals"));
    expect(all).toEqual(expect.arrayContaining([wp, pp]));
    const work = (await (await personCall("GET", "/proposals?lane=work&state=pending")).json()) as Proposal[];
    expect(work.map((x) => x.id)).toContain(wp);
    expect(work.every((x) => x.lane === "work" && x.state === "pending")).toBe(true);
    const personal = await ids(await personCall("GET", "/proposals?lane=personal"));
    expect(personal).toContain(pp);
    expect(personal).not.toContain(wp);
    expect((await personCall("GET", "/proposals?lane=other")).status).toBe(422);
    const d = await personCall("POST", `/proposals/${wp}/decide`, { decision: "approve" });
    expect(d.status).toBe(200);
    expect((await d.json()) as Proposal).toMatchObject({ lane: "work", state: "approved" });
  });
});
