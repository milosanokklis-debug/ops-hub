import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    test: {
      maxWorkers: Number(process.env.OPSCTL_CHECK_JOBS) || undefined,
      projects: [
        {
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.toml" },
              miniflare: {
                // A second, empty database for the migration test (test/v3-migration.test.ts).
                d1Databases: ["MIG_DB"],
                bindings: {
                  TEST_MIGRATIONS: migrations,
                  ACCESS_AUD: "test-aud",
                  // Test-only values for the v2 Worker secrets (the real ones are set with wrangler secret put).
                  LINK_SECRET: "test-link-secret",
                  REPLAN_SECRET: "test-replan-secret",
                  GITHUB_WEBHOOK_SECRET: "test-github-secret",
                  MCP_TOKEN_PERSONAL: "test-mcp-personal",
                  MCP_TOKEN_WORK: "test-mcp-work",
                  OWNER_FORWARD_CLIENT_IDS: "planner.access, second.access",
                  OWNER_FORWARD_AUD: "planner-aud",
                  OWNER_EMAILS: "owner@example.edu",
                },
              },
            }),
          ],
          test: { name: "worker", include: ["test/**/*.test.ts"], setupFiles: ["./test/apply-migrations.ts"] },
        },
        {
          test: { name: "client", include: ["packages/client/test/**/*.test.ts"], environment: "node" },
        },
        {
          // Shell script tests (run real processes, so plain node rather than the Workers pool).
          test: { name: "scripts", include: ["scripts/**/*.test.ts"], environment: "node" },
        },
      ],
    },
  };
});
