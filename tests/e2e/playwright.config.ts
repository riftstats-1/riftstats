import { defineConfig, devices } from "@playwright/test";

// Full-stack e2e: browser -> React frontend (vite preview) -> API -> Postgres <- fetcher -> mock Riot.
// Only Riot is mocked. Postgres comes from the PG* environment variables
// (a service container in CI, a local database otherwise).
// The API must be built first: npm --prefix ../../apps/api run build

const MOCK_RIOT = "http://127.0.0.1:4010";
const API = "http://127.0.0.1:3000";
// The API's CORS list allows http://localhost:1420, the same origin as `tauri dev`.
const WEB = "http://localhost:1420";

const pg = {
  PGHOST: process.env.PGHOST ?? "127.0.0.1",
  PGPORT: process.env.PGPORT ?? "5432",
  PGUSER: process.env.PGUSER ?? "riftstats",
  PGDATABASE: process.env.PGDATABASE ?? "riftstats_e2e",
  PGPASSWORD: process.env.PGPASSWORD ?? "test",
};

export default defineConfig({
  testDir: "./specs",
  // The tests share one fetcher and one database; run them one at a time.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: WEB,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      name: "mock-riot",
      command: "node mock-riot.mjs",
      url: `${MOCK_RIOT}/health`,
      reuseExistingServer: false,
    },
    {
      name: "api",
      command: "node dist/server.js",
      cwd: "../../apps/api",
      url: `${API}/ready`,
      env: { ...pg, MODE: "api", PORT: "3000", LOG_LEVEL: "warn" },
      reuseExistingServer: !process.env.CI,
    },
    {
      name: "fetcher",
      command: "node dist/server.js",
      cwd: "../../apps/api",
      url: "http://127.0.0.1:3001/health",
      env: {
        ...pg,
        MODE: "fetcher",
        PORT: "3001",
        LOG_LEVEL: "warn",
        RIOT_API_KEY: "e2e-fake-key",
        RIOT_API_BASE_URL: MOCK_RIOT,
      },
      reuseExistingServer: false,
    },
    {
      name: "web",
      // Builds the real production bundle against the local API, without sample data.
      command: "npm run build && npx vite preview --port 1420 --strictPort",
      cwd: "../../apps/desktop",
      url: WEB,
      timeout: 180_000,
      env: {
        VITE_API_URL: API,
        VITE_USE_MOCK: "false",
        // Images are not under test; point them at the mock so no request leaves the runner.
        VITE_ASSET_URL: MOCK_RIOT,
      },
      reuseExistingServer: !process.env.CI,
    },
  ],
});
