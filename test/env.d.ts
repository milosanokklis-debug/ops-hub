declare namespace Cloudflare {
  interface Env extends globalThis.Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    MIG_DB: D1Database;
  }
}

declare module "*?raw" {
  const text: string;
  export default text;
}
