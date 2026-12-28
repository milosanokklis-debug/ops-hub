/** Contract v3.66: device connection status (never a token), its scrub and the owner fix step of each kind. */
import { badBody, isoTime, oneOf, onlyKeys, reqStr, str } from "./validate";

export const CONNECTION_KINDS = ["claude_login", "claude_ai_connector", "mcp_server", "github", "personal_agent", "device_credential"] as const;
export const CONNECTION_SOURCES = ["opsctl", "ops-pc"] as const;
export const CONNECTION_STATES = ["connected", "expiring", "expired", "failing", "unknown"] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
export const MAX_CONNECTIONS = 50;
const ERROR_MAX = 300;

const SECRETS = [
  /(?:Set-)?Cookie:[^\n]*/gi,
  /Authorization:\s*\S+(?:\s+\S+)?/gi,
  /\b[a-z][\w+.-]*:\/\/[^\s/@]*@\S*/gi,
  /gh[opsu]_\w+/g,
  /github_pat_\w+/g,
  /sk-ant-\S+/g,
  /Bearer\s+\S+/gi,
  /token["']?\s*[=:]\s*["']?[^\s"',}]+/gi,
  /[A-Za-z0-9+/=_-]{32,}/g,
];

/** Text with every token-like run replaced by [redacted]. */
export const redact = (s: string): string => SECRETS.reduce((t, re) => t.replace(re, "[redacted]"), s);

/** `redact`, cut to 300 characters. */
export const scrub = (s: string): string => redact(s).slice(0, ERROR_MAX);

export interface ConnectionItem { name: string; kind: ConnectionKind; state: string; detail: string | null; account: string | null; last_error: string | null; checked_at: string }

/** The `connections` list of a device report: at most 50 items, unique names, text scrubbed. */
export function connectionItems(v: unknown): ConnectionItem[] {
  if (!Array.isArray(v) || v.length > MAX_CONNECTIONS) throw badBody(`connections must be an array of at most ${MAX_CONNECTIONS} items`);
  const seen = new Set<string>();
  return v.map((x, i) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) throw badBody(`connections[${i}] must be an object`);
    const o = x as Record<string, unknown>;
    onlyKeys(o, ["name", "kind", "state", "detail", "account", "last_error", "checked_at"]);
    const name = reqStr(o.name, `connections[${i}].name`, 200);
    if (scrub(name) !== name) throw badBody(`connections[${i}].name looks like it holds a secret`);
    if (seen.has(name)) throw badBody(`connections[${i}].name "${name}" is listed twice`);
    seen.add(name);
    const kind = oneOf(o.kind, `connections[${i}].kind`, CONNECTION_KINDS);
    if (kind === "personal_agent" && !/^(canvas|email):[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(name))
      throw badBody(`connections[${i}].name "${name}" must be canvas:<label> or email:<label>`);
    const detail = str(o.detail, `connections[${i}].detail`, { optional: true, nullable: true, max: 200 });
    const account = str(o.account, `connections[${i}].account`, { optional: true, nullable: true, max: 200 });
    const err = o.last_error === undefined || o.last_error === null ? null : reqStr(o.last_error, `connections[${i}].last_error`, Infinity).slice(0, 4000);
    return {
      name,
      kind,
      state: oneOf(o.state, `connections[${i}].state`, CONNECTION_STATES),
      detail: detail ? scrub(detail) : null,
      account: account ? scrub(account) : null,
      last_error: err ? scrub(err) : null,
      checked_at: isoTime(o.checked_at, `connections[${i}].checked_at`),
    };
  });
}

export interface Fix { text: string; owner_only: true; url?: string }

const CONNECTORS_URL = "https://claude.ai/settings/connectors";

/** v3.107: opsctl marks an MCP server attached to one lane in `detail`, with how it is signed in to and its host. */
const LANE_SERVER = /^lane (login|key|open): /;

/** The owner's fix step for one connection; a Claude login (v3.105), a lane server's login (v3.107) and a credential (v3.110) are done on the site. */
export function fixFor(c: { kind: string; name: string; detail: string | null; account: string | null }, device: string): Fix {
  const as = c.account ? ` (signed in as ${c.account})` : "";
  switch (c.kind) {
    case "claude_login":
      return { owner_only: true, text: `Sign in from the site's Connections page, or on ${device}, run \`claude auth login\` as the agent user and finish the browser login${c.account ? ` as ${c.account}` : ""}.` };
    case "claude_ai_connector":
      return {
        owner_only: true,
        url: CONNECTORS_URL,
        text: `Reconnect ${c.name.replace(/^claude\.ai /, "")} at claude.ai > Settings > Connectors${as}. It is fixed once for every device on that Claude account.`,
      };
    case "mcp_server":
      switch (LANE_SERVER.exec(c.detail ?? "")?.[1]) {
        case "login":
          return { owner_only: true, text: `Sign in to ${c.name} from the site's Connections page.` };
        case "key":
          return { owner_only: true, text: `Add the key of ${c.name} for ${device} on the site's Connections page.` };
        case "open":
          return { owner_only: true, text: `${c.name} needs no login: re-test ${device} from the Connections page.` };
      }
      return { owner_only: true, text: `On ${device}, start \`claude\`${as}, run /mcp, pick ${c.name} and choose Authenticate.` };
    case "device_credential":
      return { owner_only: true, text: `Add ${c.name} for ${device} on the site's Connections page.` };
    case "personal_agent": {
      const [agent, label] = c.name.split(":", 2);
      return agent === "canvas"
        ? { owner_only: true, text: `On ${device}, as the lane user, run \`ops-pc canvas login ${label}\` and sign in to Canvas in the window that opens.` }
        : { owner_only: true, text: `On ${device}, run \`ops-pc email login ${label}\` and sign in as ${c.account ?? label}.` };
    }
    default:
      return { owner_only: true, text: `On ${device}, run \`gh auth login -h github.com\` and sign in as ${c.account ?? c.detail ?? c.name}.` };
  }
}
