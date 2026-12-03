import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            ADMIN_IDS: "9901",
            OSU_CLIENT_ID: "1",
            OSU_CLIENT_SECRET: "test",
            ACCOUNT_CEILING: "10",
            INLINE_CALLS: "5",
            SITE_URL: "https://site.test",
            OSU_REDIRECT_URI: "https://api.test/api/auth/callback",
            NOTIFY_SECRET: "test-notify",
            REPLAYS_ORIGIN: "https://replays.test",
            MOVED_FROM: "moved.test",
            REPLAYS_MOVED_FROM: "moved-replays.test",
          },
          serviceBindings: {
            CHECKER: () => Response.json({ verdict: "passed", notes: [] }),
            TGBOT: () => Response.json({ ok: true }),
            SCANNER: () => Response.json({ kicked: true }),
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
