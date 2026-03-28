/**
 * e2e/global-teardown.ts
 *
 * Runs once after the entire Playwright test suite.
 *
 * Responsibilities:
 *   1. Delete the test store (ON DELETE CASCADE removes all heatmap_sessions).
 *   2. Remove the temporary credentials file.
 */

import { Pool } from 'pg';
import * as fs from 'fs';
import { TEST_STORE_ID, CREDENTIALS_FILE } from './global-setup';

export default async function globalTeardown(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    // Non-fatal: log and continue — the credentials file cleanup still runs.
    console.warn(
      '[e2e/global-teardown] DATABASE_URL not set; skipping DB cleanup. ' +
      'Manually remove the store row for ' + TEST_STORE_ID
    );
  } else {
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const result = await pool.query(
        'DELETE FROM stores WHERE id = $1',
        [TEST_STORE_ID]
      );
      const deleted = result.rowCount ?? 0;
      console.log(
        `[e2e/global-teardown] removed ${deleted} store row(s) for ${TEST_STORE_ID} ` +
        `(heatmap_sessions removed via CASCADE)`
      );
    } catch (err) {
      console.error(
        '[e2e/global-teardown] DB cleanup error (non-fatal):',
        (err as Error).message
      );
    } finally {
      await pool.end();
    }
  }

  // Remove the credentials file regardless of DB outcome.
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      fs.unlinkSync(CREDENTIALS_FILE);
      console.log(`[e2e/global-teardown] removed credentials file`);
    }
  } catch (err) {
    console.warn(
      '[e2e/global-teardown] could not remove credentials file:',
      (err as Error).message
    );
  }
}
