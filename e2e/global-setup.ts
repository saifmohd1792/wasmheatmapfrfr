/**
 * e2e/global-setup.ts
 *
 * Runs once before the entire Playwright test suite.
 *
 * Responsibilities:
 *   1. Connect to PostgreSQL using DATABASE_URL.
 *   2. Insert (or upsert) a test store row with a known collect_token.
 *   3. Write the credentials to `.e2e-credentials.json` so individual
 *      tests can load them without environment variable gymnastics.
 *
 * The test store is cleaned up by global-teardown.ts after all tests finish.
 */

import { Pool } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

export const TEST_STORE_ID = 'e2e-test.myshopify.com';
export const CREDENTIALS_FILE = path.resolve(__dirname, '../.e2e-credentials.json');

export default async function globalSetup(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      '[e2e/global-setup] DATABASE_URL environment variable is not set.\n' +
      'Example: DATABASE_URL=postgres://user:pass@localhost:5432/heatmap npm run test:e2e'
    );
  }

  const pool = new Pool({ connectionString: databaseUrl });

  let collectToken: string;
  try {
    // Generate a fresh 32-byte hex token for this test run.
    collectToken = crypto.randomBytes(32).toString('hex');

    await pool.query(
      `INSERT INTO stores (id, shopify_access_token, collect_token)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE
         SET shopify_access_token = EXCLUDED.shopify_access_token,
             collect_token        = EXCLUDED.collect_token`,
      [TEST_STORE_ID, 'test-shopify-access-token-e2e', collectToken]
    );

    console.log(`[e2e/global-setup] test store created: ${TEST_STORE_ID}`);
  } finally {
    await pool.end();
  }

  // Write credentials to a well-known path read by tests at runtime.
  const credentials = { storeId: TEST_STORE_ID, collectToken };
  fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(credentials, null, 2), 'utf8');

  console.log(`[e2e/global-setup] credentials written to ${CREDENTIALS_FILE}`);
}
