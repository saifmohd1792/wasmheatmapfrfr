/**
 * perf/k6/collect_load.js  —  k6 load test for POST /api/heatmap/collect
 *
 * Simulates 100 concurrent pixel transmissions, each sending a valid
 * RLE-compressed binary payload for a 1280×800 viewport.
 *
 * Prerequisites:
 *   1. Server running:   cd server && npm run dev
 *   2. Credentials set:  run perf/k6/create_test_stores.js first, OR
 *      pass env vars:    STORE_ID and COLLECT_TOKEN
 *
 * Run:
 *   k6 run --env STORE_ID=mystore.myshopify.com \
 *          --env COLLECT_TOKEN=abc123 \
 *          perf/k6/collect_load.js
 *
 *   # Using stores file (recommended for avoiding rate limits):
 *   k6 run --env STORES_FILE=perf/k6/test_stores.json \
 *          perf/k6/collect_load.js
 *
 * Rate-limit note:
 *   The server enforces 10 req/s per store.  When STORES_FILE is used with
 *   ≥10 stores, each VU gets its own store and stays under the limit.
 *   Without STORES_FILE and with 100 VUs, expect HTTP 429 responses —
 *   these are treated as "rate-limited" (not test failures) in thresholds.
 *
 * Thresholds (test FAILS if violated):
 *   http_req_duration p(95) < 2000 ms
 *   http_req_failed   rate  < 5%   (429s excluded — see errorRate custom metric)
 *   error_rate        rate  < 0.01 (non-429 failures only)
 */

import http              from 'k6/http';
import { check, sleep }  from 'k6';
import { Rate, Trend }   from 'k6/metrics';
import { uuidv4 }        from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

// ── Custom metrics ────────────────────────────────────────────────────────────

/** Tracks only genuine errors (non-429). */
const errorRate     = new Rate('error_rate');
/** Tracks 429 rate-limit responses (expected under high concurrency). */
const rateLimitRate = new Rate('rate_limit_rate');
/** Tracks server-side processing time from response headers when available. */
const collectDuration = new Trend('collect_duration', true);

// ── Options ───────────────────────────────────────────────────────────────────

export const options = {
  scenarios: {
    concurrent_pixel_transmissions: {
      executor:  'constant-vus',
      vus:       100,
      duration:  '30s',
      gracefulStop: '5s',
    },
  },

  thresholds: {
    'http_req_duration':   ['p(95)<2000'],   // 95th pct < 2 s
    'http_req_failed':     ['rate<0.05'],    // < 5% HTTP failures (incl. 429)
    'error_rate':          ['rate<0.01'],    // < 1% genuine errors (excl. 429)
    'collect_duration':    ['p(95)<2000'],
  },
};

// ── RLE binary encoder ────────────────────────────────────────────────────────
// Self-contained: no external imports.  Matches lib.rs / e2e/support/binary.ts.

const CELL_PIXELS = 16;

function u32BE(arr, off, v) {
  arr[off]   = (v >>> 24) & 0xff;
  arr[off+1] = (v >>> 16) & 0xff;
  arr[off+2] = (v >>>  8) & 0xff;
  arr[off+3] =  v         & 0xff;
}
function u16BE(arr, off, v) {
  arr[off]   = (v >>> 8) & 0xff;
  arr[off+1] =  v        & 0xff;
}

function buildPayload(viewportWidth, viewportHeight, nClicks, nMoves) {
  const gw = Math.ceil(viewportWidth  / CELL_PIXELS);
  const gh = Math.ceil(viewportHeight / CELL_PIXELS);
  const n  = gw * gh;

  const clicks = new Int32Array(n);
  const moves  = new Int32Array(n);

  for (let i = 0; i < nClicks; i++) clicks[(i * 23 + 7)  % n]++;
  for (let i = 0; i < nMoves;  i++) moves[ (i *  7 + 30) % n]++;

  // RLE encode
  const runs = [];
  let i = 0;
  while (i < n) {
    const c = clicks[i], m = moves[i];
    let len = 1;
    while (i + len < n && clicks[i+len] === c && moves[i+len] === m && len < 65535) len++;
    runs.push([len, c, m]);
    i += len;
  }

  const origSize = n * 8;
  const out = new Uint8Array(8 + runs.length * 10);
  out[0] = 0x48; out[1] = 0x01; out[2] = 0x00; out[3] = 0x00;
  u32BE(out, 4, origSize);

  let off = 8;
  for (const [count, click, move] of runs) {
    u16BE(out, off,     count);
    u32BE(out, off + 2, click);
    u32BE(out, off + 6, move);
    off += 10;
  }

  return out.buffer;
}

// ── Store credential helpers ──────────────────────────────────────────────────

/**
 * Load stores from STORES_FILE or fall back to single STORE_ID / COLLECT_TOKEN.
 * Returns an array of { storeId, collectToken } objects.
 */
function loadStores() {
  const storesFile = __ENV.STORES_FILE;
  if (storesFile) {
    try {
      const raw = open(storesFile);
      return JSON.parse(raw);
    } catch (e) {
      console.warn(`[k6] Could not load STORES_FILE (${storesFile}): ${e}`);
    }
  }
  // Fall back to single store from env.
  const storeId      = __ENV.STORE_ID      || 'e2e-test.myshopify.com';
  const collectToken = __ENV.COLLECT_TOKEN || '';
  if (!collectToken) {
    console.warn('[k6] No COLLECT_TOKEN set — requests will return 401');
  }
  return [{ storeId, collectToken }];
}

// ── Setup (runs once, before VUs start) ───────────────────────────────────────

export function setup() {
  const stores  = loadStores();
  // Pre-build one payload per distinct viewport size (reused by all VUs).
  const payload1280x800  = buildPayload(1280, 800,  50, 200);
  const payload1920x1080 = buildPayload(1920, 1080, 50, 200);

  console.log(`[k6] ${stores.length} test store(s) loaded`);
  console.log(`[k6] payload sizes: ${payload1280x800.byteLength} B (1280×800) | ${payload1920x1080.byteLength} B (1920×1080)`);

  return { stores, payload1280x800, payload1920x1080 };
}

// ── VU function ───────────────────────────────────────────────────────────────

const SERVER_BASE = __ENV.SERVER_BASE || 'http://localhost:3000';

export default function (data) {
  const { stores } = data;
  // Each VU uses a deterministic store index to spread load.
  const { storeId, collectToken } = stores[(__VU - 1) % stores.length];

  // Alternate viewport sizes across iterations to exercise different grid sizes.
  const useWide  = __ITER % 2 === 0;
  const vp       = useWide ? { w: 1920, h: 1080 } : { w: 1280, h: 800 };
  const payload  = useWide ? data.payload1920x1080 : data.payload1280x800;

  const sessionId = uuidv4();
  const params = new URLSearchParams({
    storeId,
    sessionId,
    timestamp:      String(Date.now()),
    viewportWidth:  String(vp.w),
    viewportHeight: String(vp.h),
  });

  const url  = `${SERVER_BASE}/api/heatmap/collect?${params}`;
  const body = payload;
  const reqParams = {
    headers: {
      'Content-Type':  'application/octet-stream',
      'Authorization': `Bearer ${collectToken}`,
    },
    tags: { name: 'collect', viewport: `${vp.w}x${vp.h}` },
  };

  const res = http.post(url, body, reqParams);

  collectDuration.add(res.timings.duration);

  const isRateLimit = res.status === 429;
  const isError     = !res.ok() && !isRateLimit;

  rateLimitRate.add(isRateLimit ? 1 : 0);
  errorRate.add(isError ? 1 : 0);

  check(res, {
    'status is 200 or 429': (r) => r.status === 200 || r.status === 429,
    'response has body':    (r) => r.body !== null && r.body.length > 0,
  });

  if (res.status === 200) {
    check(res, {
      'ok: true in body': (r) => {
        try { return JSON.parse(r.body).ok === true; } catch { return false; }
      },
    });
  }

  // Brief pause to avoid thundering-herd on the rate limiter.
  sleep(0.1);
}

// ── Teardown ──────────────────────────────────────────────────────────────────

export function teardown(data) {
  console.log(`[k6] Teardown: ${data.stores.length} store(s) used during test.`);
}
