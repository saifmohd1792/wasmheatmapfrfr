/**
 * perf/k6/dashboard_load.js  —  k6 load test for dashboard GET endpoints
 *
 * Simulates concurrent dashboard consumers fetching grid data and stats.
 * Covers two scenarios:
 *   A) 50 concurrent GET /api/heatmap/:storeId   (grid data, 60 s cache)
 *   B) 25 concurrent GET /api/heatmap/:storeId/stats (5-min cache)
 *
 * Both are read-only and benefit from Redis caching.  A cache-warm run
 * is performed in setup() so VUs always hit the hot path.
 *
 * Prerequisites:
 *   1. Server running:  cd server && npm run dev
 *   2. At least one session exists for the test store (run collect_load first,
 *      or POST one manually).
 *
 * Run:
 *   k6 run --env STORE_ID=...  --env COLLECT_TOKEN=... \
 *          perf/k6/dashboard_load.js
 *
 * Thresholds:
 *   GET /grid  (cached) p(95) < 100 ms   (2× the 50 ms target)
 *   GET /stats (cached) p(95) < 100 ms
 *   error_rate          < 0.1%
 */

import http             from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend }  from 'k6/metrics';

// ── Custom metrics ────────────────────────────────────────────────────────────

const errorRate   = new Rate('error_rate');
const gridDur     = new Trend('grid_duration',  true);
const statsDur    = new Trend('stats_duration', true);

// ── Options ───────────────────────────────────────────────────────────────────

export const options = {
  scenarios: {
    grid_readers: {
      executor:    'constant-vus',
      vus:         50,
      duration:    '30s',
      gracefulStop: '5s',
      exec:        'gridVU',
    },
    stats_readers: {
      executor:    'constant-vus',
      vus:         25,
      duration:    '30s',
      gracefulStop: '5s',
      exec:        'statsVU',
      // stagger by 2 s so grid VUs prime the cache first
      startTime:   '2s',
    },
  },

  thresholds: {
    'http_req_duration{type:grid}':  ['p(95)<100'],
    'http_req_duration{type:stats}': ['p(95)<100'],
    'error_rate':                     ['rate<0.001'],
    'grid_duration':                  ['p(95)<100'],
    'stats_duration':                 ['p(95)<100'],
  },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

const SERVER_BASE  = __ENV.SERVER_BASE  || 'http://localhost:3000';
const STORE_ID     = __ENV.STORE_ID     || 'e2e-test.myshopify.com';
const COLLECT_TOKEN = __ENV.COLLECT_TOKEN || '';

function authHeaders() {
  return { Authorization: `Bearer ${COLLECT_TOKEN}` };
}

// ── Setup: warm the cache ─────────────────────────────────────────────────────

export function setup() {
  if (!COLLECT_TOKEN) {
    console.warn('[k6] COLLECT_TOKEN is not set — requests will return 401');
    return;
  }

  console.log(`[k6] Warming cache for store: ${STORE_ID}`);

  const gridRes  = http.get(`${SERVER_BASE}/api/heatmap/${STORE_ID}`, { headers: authHeaders() });
  const statsRes = http.get(`${SERVER_BASE}/api/heatmap/${STORE_ID}/stats`, { headers: authHeaders() });

  if (gridRes.status === 404) {
    console.warn(
      '[k6] No data found for store — POST at least one session before running dashboard tests.\n' +
      '     Run: k6 run perf/k6/collect_load.js'
    );
  }

  console.log(`[k6] Cache warm: grid=${gridRes.status} stats=${statsRes.status}`);
}

// ── VU: GET /grid ─────────────────────────────────────────────────────────────

export function gridVU() {
  const res = http.get(
    `${SERVER_BASE}/api/heatmap/${STORE_ID}`,
    {
      headers: authHeaders(),
      tags:    { type: 'grid', name: 'GET /grid' },
    },
  );

  gridDur.add(res.timings.duration);
  errorRate.add(res.status !== 200 && res.status !== 404 ? 1 : 0);

  check(res, {
    'grid: status 200 or 404': (r) => r.status === 200 || r.status === 404,
    'grid: has body':          (r) => (r.body?.length ?? 0) > 0,
  });

  if (res.status === 200) {
    check(res, {
      'grid: has gridWidth':  (r) => { try { return JSON.parse(r.body).gridWidth > 0; } catch { return false; } },
      'grid: has gridData':   (r) => { try { return typeof JSON.parse(r.body).gridData === 'string'; } catch { return false; } },
      'grid: X-Cache header': (r) => r.headers['X-Cache'] !== undefined,
    });
  }

  sleep(0.05);
}

// ── VU: GET /stats ─────────────────────────────────────────────────────────────

export function statsVU() {
  const res = http.get(
    `${SERVER_BASE}/api/heatmap/${STORE_ID}/stats`,
    {
      headers: authHeaders(),
      tags:    { type: 'stats', name: 'GET /stats' },
    },
  );

  statsDur.add(res.timings.duration);
  errorRate.add(res.status !== 200 && res.status !== 404 ? 1 : 0);

  check(res, {
    'stats: status 200 or 404': (r) => r.status === 200 || r.status === 404,
    'stats: has body':          (r) => (r.body?.length ?? 0) > 0,
  });

  if (res.status === 200) {
    check(res, {
      'stats: totalClicks >= 0':   (r) => { try { return JSON.parse(r.body).totalClicks >= 0; } catch { return false; } },
      'stats: sessionCount >= 0':  (r) => { try { return JSON.parse(r.body).sessionCount >= 0; } catch { return false; } },
      'stats: has topRegions':     (r) => { try { return Array.isArray(JSON.parse(r.body).topRegions); } catch { return false; } },
    });
  }

  sleep(0.05);
}
