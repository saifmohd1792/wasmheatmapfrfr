import { defineConfig, devices } from '@playwright/test';
import * as path from 'path';

/**
 * Playwright configuration for end-to-end heatmap workflow tests.
 *
 * Test environment:
 *   - Server : Express API on http://localhost:3000 (started by webServer)
 *   - Browser: Chromium (headless)
 *   - DB     : PostgreSQL via DATABASE_URL env var
 *
 * Run:
 *   npm run test:e2e
 *   DATABASE_URL=postgres://... npm run test:e2e
 */
export default defineConfig({
  testDir: path.resolve(__dirname, 'e2e'),

  /* Run all tests in a single worker — tests share a DB store row. */
  fullyParallel: false,
  workers: 1,

  /* No retries: E2E failures should be investigated, not silently retried. */
  retries: 0,

  /* Per-test timeout: 30 s for network/DB round-trips. */
  timeout: 30_000,

  /* Reporter: verbose in CI, dot locally. */
  reporter: process.env.CI ? 'github' : 'list',

  globalSetup:    path.resolve(__dirname, 'e2e/global-setup.ts'),
  globalTeardown: path.resolve(__dirname, 'e2e/global-teardown.ts'),

  use: {
    headless: true,
    /* Capture screenshot on failure for debugging. */
    screenshot: 'only-on-failure',
    /* Record a trace on first retry (there are none, but good practice). */
    trace: 'on-first-retry',
    /* All API requests in tests default to the server base. */
    baseURL: 'http://localhost:3000',
  },

  /* Start the Express server before running tests. */
  webServer: {
    command: 'cd server && npm run dev',
    url: 'http://localhost:3000/health',
    /* Re-use an already-running dev server locally; always start fresh in CI. */
    reuseExistingServer: !process.env.CI,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
