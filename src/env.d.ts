interface Env {
  DB: D1Database;
  /** Access team domain without scheme, e.g. myteam.cloudflareaccess.com */
  ACCESS_TEAM_DOMAIN: string;
  /** Audience tag of the main Access application; empty means /v1 fails closed. */
  ACCESS_AUD: string;
}
