import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

describe("v3.71 GET /runs?agent=", () => {
  it("returns only that lane's runs of that agent, newest first; a bad name is 422", async () => {
    const hub = await makeDevice("hub");
    const other = await makeDevice("personal");
    const run = (d: typeof hub, run_key: string, agent: string, min: number) =>
      deviceCall(d, "POST", "/runs", { run_key, role: "builder", agent, started_at: ago(min) });
    expect((await run(hub, "af-old", "agent-maker", 30)).status).toBe(200);
    expect((await run(hub, "af-new", "agent-maker", 10)).status).toBe(200);
    expect((await run(hub, "af-ops", "ops-builder", 5)).status).toBe(200);
    expect((await run(other, "af-personal", "agent-maker", 1)).status).toBe(200);

    const keys = async (r: Response) => ((await r.json()) as { run_key: string; agent: string }[]).filter((x) => x.run_key.startsWith("af-")).map((x) => x.run_key);
    const person = await personCall("GET", "/runs?lane=hub&agent=agent-maker&limit=10");
    expect(person.status).toBe(200);
    expect(await keys(person)).toEqual(["af-new", "af-old"]);
    const device = await deviceCall(hub, "GET", "/runs?agent=agent-maker&limit=10");
    expect(await keys(device)).toEqual(["af-new", "af-old"]);

    expect((await personCall("GET", "/runs?lane=hub&agent=Bad%20Name")).status).toBe(422);
  });
});
