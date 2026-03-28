/**
 * perf/k6/create_test_stores.ts
 *
 * Creates N test stores in PostgreSQL and writes their credentials to
 * perf/k6/test_stores.json for use by the k6 load scripts.
 *
 * Run:
 *   DATABASE_URL=postgres://... npx ts-node -P perf/tsconfig.json \
 *     perf/k6/create_test_stores.ts [N]
 *
 *   Default N = 100 (one store per VU to stay under the 10 req/s rate limit).
 *
 * Cleanup:
 *   Run with --cleanup flag to delete all created stores:
 *   npx ts-node ... perf/k6/create_test_stores.ts --cleanup
 */

import { Pool }   from 'pg';
import * as fs    from 'fs';
import * as path  from 'path';
import * as crypto from 'crypto';

const OUTPUT_FILE = path.resolve(__dirname, 'test_stores.json');
const ID_PREFIX   = 'perf-load-';

interface StoreEntry { storeId: string; collectToken: string; }

async function main(): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error('ERROR: DATABASE_URL environment variable is not set.');
    process.exit(1);
  }

  const args    = process.argv.slice(2);
  const cleanup = args.includes('--cleanup');
  const N       = parseInt(args.find((a) => /^\d+$/.test(a)) ?? '100', 10);

  const pool = new Pool({ connectionString: dbUrl });

  try {
    if (cleanup) {
      const result = await pool.query(
        `DELETE FROM stores WHERE id LIKE $1`,
        [`${ID_PREFIX}%`],
      );
      console.log(`Deleted ${result.rowCount ?? 0} perf test store(s).`);
      if (fs.existsSync(OUTPUT_FILE)) {
        fs.unlinkSync(OUTPUT_FILE);
        console.log(`Removed ${OUTPUT_FILE}`);
      }
      return;
    }

    console.log(`Creating ${N} perf test stores...`);
    const stores: StoreEntry[] = [];

    for (let i = 0; i < N; i++) {
      const storeId      = `${ID_PREFIX}${String(i).padStart(4, '0')}.myshopify.com`;
      const collectToken = crypto.randomBytes(32).toString('hex');

      await pool.query(
        `INSERT INTO stores (id, shopify_access_token, collect_token)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE
           SET collect_token = EXCLUDED.collect_token`,
        [storeId, `perf-shopify-token-${i}`, collectToken],
      );

      stores.push({ storeId, collectToken });

      if ((i + 1) % 10 === 0) process.stdout.write(`  ${i + 1}/${N}\r`);
    }
    process.stdout.write('\n');

    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(stores, null, 2), 'utf8');
    console.log(`\nDone. ${N} stores written to ${OUTPUT_FILE}`);
    console.log(`\nRun k6 with:`);
    console.log(`  k6 run --env STORES_FILE=perf/k6/test_stores.json perf/k6/collect_load.js`);
    console.log(`\nCleanup when done:`);
    console.log(`  npx ts-node perf/k6/create_test_stores.ts --cleanup`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
