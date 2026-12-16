import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  timeout: 90_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: process.env.BASE_URL ?? "http://127.0.0.1:11400/fpm-capacity-planner/", trace: "retain-on-failure" },
  webServer: process.env.BASE_URL ? undefined : { command: "node scripts/serve.mjs", url: "http://127.0.0.1:11400/fpm-capacity-planner/", reuseExistingServer: true },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
