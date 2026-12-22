import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { STATES, FLAG_KINDS } from "../src/routes/jobs/shared";
import { publicKey } from "../src/routes/public";
import { routes } from "../src/routes/all";
import { renderApiDoc } from "./api-doc";

// The route table reaches the mailer, and Node cannot load this Workers-only module.
vi.mock("cloudflare:email", () => ({ EmailMessage: class {} }));

const handler = async () => new Response();
const render = () => renderApiDoc(routes, STATES, FLAG_KINDS);

describe("docs/api.md", () => {
  it("is out of date? run `npm run docs:api` and commit the result", async () => {
    await expect(render()).toMatchFileSnapshot("../docs/api.md");
  });

  it("fits on one page", () => {
    const lines = render().trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(20);
    expect(lines.length).toBeLessThanOrEqual(100);
  });

  it("lists every state and flag kind", () => {
    for (const name of [...STATES, ...FLAG_KINDS]) expect(render()).toContain(`\`${name}\``);
  });

  it("follows a new route, state and flag kind", () => {
    const extra = { method: "PUT", pattern: /^\/made-up\/([^/]+)$/, bases: ["person" as const], handler };
    expect(renderApiDoc([...routes, extra], STATES, FLAG_KINDS)).toContain("PUT[p] /made-up/:id");
    expect(renderApiDoc(routes, [...STATES, "made_up_state"], FLAG_KINDS)).toContain("`made_up_state`");
    expect(renderApiDoc(routes, STATES, [...FLAG_KINDS, "made_up_flag"])).toContain("`made_up_flag`");
  });

  it("marks a method by who can call it, per method", () => {
    const at = (method: string, bases: ("device" | "person")[]) => ({ method, pattern: /^\/x\/(\d{1,7})$/, bases, handler });
    const text = renderApiDoc([at("GET", ["device", "person"]), at("POST", ["device"]), at("PATCH", ["person"])], [], []);
    expect(text).toContain("`GET PATCH[p] POST[d] /x/:n`");
  });

  it("names the lanes an area accepts, once", () => {
    const at = (path: string) => ({ method: "GET", pattern: new RegExp(`^/y/(personal|work)${path}$`), bases: ["person" as const], handler });
    const line = renderApiDoc([at(""), at("/z")], [], []).split("\n").find((l) => l.startsWith("- y"))!;
    expect(line).toBe("- y (:lane = personal, work): `GET[p] /y/:lane`, `GET[p] /y/:lane/z`");
  });

  it.each([/^\/q\/([0-9a-f]{24})$/, /^\/q(?:\/([^/]+))?$/, /^\/q\/(yes|no)$/])("refuses the unknown regex %s", (pattern) => {
    expect(() => renderApiDoc([{ method: "GET", pattern, bases: ["person"], handler }], [], [])).toThrow(/cannot show/);
  });

  it("lists only public POST routes the hub knows", () => {
    const paths = [...render().matchAll(/`(?:GET )?POST (\/p\/[^`]+)`/g)].map((m) => m[1]);
    expect(paths.length).toBeGreaterThanOrEqual(3);
    for (const path of paths) expect(publicKey("POST", path.replace(":token", "x")), path).not.toBe("route:other");
  });
});

describe("the changelog points to docs/api.md", () => {
  const read = (file: string) => readFileSync(resolve(__dirname, "..", file), "utf8");

  it("contract.md says at the top that it is the changelog", () => {
    const top = read("docs/contract.md").split("\n").slice(0, 8).join("\n");
    expect(top).toContain("changelog");
    expect(top).toContain("docs/api.md");
  });

  it("README.md names the page and the command", () => {
    const readme = read("README.md");
    expect(readme).toContain("docs/api.md");
    expect(readme).toContain("npm run docs:api");
  });
});
