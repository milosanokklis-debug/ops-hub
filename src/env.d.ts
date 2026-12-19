interface Env {
  DB: D1Database;
  /** Access team domain without scheme, e.g. myteam.cloudflareaccess.com */
  ACCESS_TEAM_DOMAIN: string;
  /** Audience tag of the main Access application (a Worker secret); unset or empty means /v1 fails closed. */
  ACCESS_AUD: string;
  // ---- contract v2 (Worker secrets unless noted; each feature fails closed or skips when unset) ----
  /** HMAC key for one-tap links (/p/a). */
  LINK_SECRET?: string;
  /** HMAC key for the optional replan POST. */
  REPLAN_SECRET?: string;
  /** GitHub webhook secret (/p/github). */
  GITHUB_WEBHOOK_SECRET?: string;
  /** Per-lane MCP tokens (/p/mcp). */
  MCP_TOKEN_PERSONAL?: string;
  MCP_TOKEN_WORK?: string;
  /** Owner forwarding (X-Owner-Access-Jwt): comma-separated service-token client ids allowed to forward the owner's Access JWT. */
  OWNER_FORWARD_CLIENT_IDS?: string;
  /** Owner forwarding: the AUD of the app whose Access JWT is forwarded (the planner's). */
  OWNER_FORWARD_AUD?: string;
  /** Owner forwarding: comma-separated owner emails a forwarded JWT may map to. */
  OWNER_EMAILS?: string;
  /** v3.70: comma-separated Access client ids of the owner's own site; its calls with X-Owner-Access-Jwt record the owner. */
  OWNER_SITE_CLIENT_IDS?: string;
  /** Firebase service account JSON for FCM HTTP v1. */
  FCM_SERVICE_ACCOUNT?: string;
  /** Public base URL for links (var), e.g. https://hub.example.com */
  PUBLIC_BASE_URL?: string;
  /** Sender address for the summary email (var) and the send_email binding. */
  EMAIL_FROM?: string;
  MAIL?: SendEmail;
}
