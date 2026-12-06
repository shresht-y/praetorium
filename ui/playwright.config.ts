// Browser tests for the hub UI: the built UI (`ui_dist`, so run `npm run build` first) against the fake engine
// (e2e/fake-engine.ts), in Chromium. One worker: the tests share the fake engine and reset it in turn.
import { defineConfig, devices } from "@playwright/test";
import { FAKE_PORT, FAKE_URL } from "./e2e/constants.ts";

export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: FAKE_URL,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `node e2e/fake-engine.ts --port ${String(FAKE_PORT)}`,
    url: `${FAKE_URL}/app/`,
    reuseExistingServer: !process.env.CI,
    stdout: "pipe",
  },
});
