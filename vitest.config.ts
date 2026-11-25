import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    test: {
      projects: [
        {
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.toml" },
              miniflare: { bindings: { TEST_MIGRATIONS: migrations, ACCESS_AUD: "test-aud" } },
            }),
          ],
          test: { name: "worker", include: ["test/**/*.test.ts"], setupFiles: ["./test/apply-migrations.ts"] },
        },
        {
          test: { name: "client", include: ["packages/client/test/**/*.test.ts"], environment: "node" },
        },
      ],
    },
  };
});
