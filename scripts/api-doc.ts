import type { Base, Route } from "../src/router";
import { CONSOLE_KEYS } from "../src/validate";

const MARK: Record<Base, string> = { device: "[d]", person: "[p]" };

/** The readable path of a route pattern, and the lane names it accepts. Throws on a regex it cannot show. */
function readable(pattern: RegExp): { path: string; lanes: string[] } {
  let lanes: string[] = [];
  const path = pattern.source
    .replace(/^\^|\$$/g, "")
    .replaceAll("\\/", "/")
    .replaceAll("([^/]+)", ":id")
    .replaceAll("(\\d{1,7})", ":n")
    .replace(/\(([a-z|]+)\)/g, (group, names: string) => {
      const found = names.split("|");
      if (!found.every((n) => (CONSOLE_KEYS as readonly string[]).includes(n))) return group;
      lanes = found;
      return ":lane";
    });
  if (!/^[a-z0-9/:-]+$/.test(path)) throw new Error(`docs/api.md cannot show the route pattern ${pattern}`);
  return { path, lanes };
}

function routeLines(routes: Route[]): string[] {
  const paths = new Map<string, { methods: Map<string, Set<Base>>; lanes: string[] }>();
  for (const r of routes) {
    const { path, lanes } = readable(r.pattern);
    const entry = paths.get(path) ?? { methods: new Map<string, Set<Base>>(), lanes };
    paths.set(path, entry);
    entry.methods.set(r.method, new Set([...(entry.methods.get(r.method) ?? []), ...r.bases]));
  }
  const areas = new Map<string, { entries: string[]; lanes: Set<string> }>();
  for (const path of [...paths.keys()].sort()) {
    const { methods, lanes } = paths.get(path)!;
    const name = path.split("/")[1];
    const area = areas.get(name) ?? { entries: [], lanes: new Set<string>() };
    areas.set(name, area);
    const marked = [...methods.keys()].sort().map((m) => {
      const bases = methods.get(m)!;
      return bases.size === 1 ? m + MARK[[...bases][0]] : m;
    });
    area.entries.push(`\`${marked.join(" ")} ${path}\``);
    for (const lane of lanes) area.lanes.add(lane);
  }
  return [...areas].map(([name, { entries, lanes }]) => {
    const names = lanes.size ? ` (:lane = ${[...lanes].join(", ")})` : "";
    return `- ${name}${names}: ${entries.join(", ")}`;
  });
}

const list = (names: readonly string[]) => names.map((n) => `\`${n}\``).join(", ");

/** The text of docs/api.md. */
export function renderApiDoc(routes: Route[], states: readonly string[], flagKinds: readonly string[]): string {
  return [
    "# Hub API",
    "",
    "Generated from the code by `scripts/api-doc.ts`; do not edit. `npm run docs:api` rewrites it.",
    "For request and response bodies, fields and rules, search [contract.md](contract.md).",
    "",
    "## Bases",
    "",
    "- `/d/v1`: a device, with a signed request.",
    "- `/v1`: a person, through Cloudflare Access.",
    "",
    "## Job states",
    "",
    list(states),
    "",
    "## Flag kinds",
    "",
    list(flagKinds),
    "",
    "## Outside the bases",
    "",
    "- `GET /health`: no auth.",
    "- `GET POST /p/a/:token`: one-tap link; the token is the proof.",
    "- `POST /p/github`: GitHub webhook, signed by GitHub.",
    "- `POST /p/mcp`, `POST /p/mcp/:token`: MCP endpoint, with an MCP token.",
    "",
    "## Routes",
    "",
    "Paths follow a base. `[d]`: only a device may call that method. `[p]`: only a person. No mark: both.",
    "",
    ...routeLines(routes),
    "",
  ].join("\n");
}
