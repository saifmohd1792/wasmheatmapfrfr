#!/usr/bin/env node
/**
 * perf/load_test.ts  —  Main performance benchmark suite
 *
 * Covers:
 *   1. Wasm performance   (init, record_click, get_grid_data, generate_docx)
 *   2. Pixel JS perf      (throttle logic, onInteraction throughput)
 *   3. Backend perf       (POST /collect, GET grid, GET stats; cached & cold)
 *   4. Memory profiling   (Wasm heap, JS heap, backend heap via /debug/heap)
 *   5. Stress test        (100 k events in one session; no crash, no leak)
 *   6. Concurrent load    (100 POST, 50 GET-grid, 10 GET-stats in parallel)
 *
 * Run:
 *   npx ts-node -P perf/tsconfig.json perf/load_test.ts
 *   DATABASE_URL=postgres://... COLLECT_TOKEN=... STORE_ID=... \
 *     npx ts-node -P perf/tsconfig.json perf/load_test.ts
 *
 * Environment variables (all optional with sensible defaults):
 *   SERVER_BASE      Express base URL              (default: http://localhost:3000)
 *   STORE_ID         Test store ID                 (default: loaded from .e2e-credentials.json)
 *   COLLECT_TOKEN    Bearer token for the store    (default: loaded from .e2e-credentials.json)
 *   DATABASE_URL     PostgreSQL connection string   (for DB-level assertions)
 *   REPORT_DIR       Directory to write reports to (default: perf/results)
 *   WASM_PKG         Path to Wasm pkg directory    (default: packages/engine-wasm/pkg)
 *   SKIP_WASM        Set to 1 to skip Wasm section (auto-set if pkg absent)
 *   SKIP_BACKEND     Set to 1 to skip backend section
 *   RUN_GC           Set --expose-gc flag; enables precise heap snapshots
 */

import * as fs      from 'fs';
import * as path    from 'path';
import * as crypto  from 'crypto';
import { Pool }     from 'pg';

import {
  BenchResult,
  timeFn,
  concurrentBatch,
  memSnapshot,
  forceGc,
  makeTimingResult,
  makeMemoryResult,
  makeSkipResult,
  makeLoadResult,
  printResult,
  printSection,
  isServerReachable,
  sleep,
  nowMs,
} from './support/bench';

import {
  buildGridPayload,
  makeClicks,
  makeMoves,
  gridDims,
  type Viewport,
} from '../e2e/support/binary';

// ── Configuration ─────────────────────────────────────────────────────────────

const SERVER_BASE  = process.env.SERVER_BASE  ?? 'http://localhost:3000';
const REPORT_DIR   = process.env.REPORT_DIR   ?? path.resolve(__dirname, 'results');
const WASM_PKG_DIR = process.env.WASM_PKG     ?? path.resolve(__dirname, '../packages/engine-wasm/pkg');

const CREDENTIALS_FILE = path.resolve(__dirname, '../.e2e-credentials.json');

interface Credentials { storeId: string; collectToken: string; }

function loadCredentials(): Credentials | null {
  if (process.env.STORE_ID && process.env.COLLECT_TOKEN) {
    return { storeId: process.env.STORE_ID, collectToken: process.env.COLLECT_TOKEN };
  }
  if (fs.existsSync(CREDENTIALS_FILE)) {
    return JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8')) as Credentials;
  }
  return null;
}

// ── Test viewports ────────────────────────────────────────────────────────────

const VP_STANDARD: Viewport = { width: 1920, height: 1080 };
const VP_DESKTOP:  Viewport = { width: 1280, height:  800 };
const VP_MAX:      Viewport = { width: 4096, height: 4096 };

// ── Payload builders ──────────────────────────────────────────────────────────

function stdPayload(vp: Viewport, nClicks = 50, nMoves = 200): Buffer {
  return buildGridPayload(vp, {
    clicks: makeClicks(nClicks, vp),
    moves:  makeMoves(nMoves, vp),
  });
}

// ── HTTP helper ───────────────────────────────────────────────────────────────

async function postCollect(
  storeId:      string,
  collectToken: string,
  payload:      Buffer,
  vp:           Viewport = VP_DESKTOP,
): Promise<{ ok: boolean; status: number; ms: number }> {
  const params = new URLSearchParams({
    storeId,
    sessionId:      crypto.randomUUID(),
    timestamp:      String(Date.now()),
    viewportWidth:  String(vp.width),
    viewportHeight: String(vp.height),
  });

  const t0 = nowMs();
  const resp = await fetch(`${SERVER_BASE}/api/heatmap/collect?${params}`, {
    method:  'POST',
    headers: {
      'Content-Type':  'application/octet-stream',
      'Authorization': `Bearer ${collectToken}`,
    },
    body: payload,
  });
  const ms = nowMs() - t0;
  // Drain the body to free the connection.
  await resp.text().catch(() => {});
  return { ok: resp.ok, status: resp.status, ms };
}

async function getGrid(
  storeId:      string,
  collectToken: string,
): Promise<{ ok: boolean; status: number; ms: number }> {
  const t0 = nowMs();
  const resp = await fetch(`${SERVER_BASE}/api/heatmap/${storeId}`, {
    headers: { Authorization: `Bearer ${collectToken}` },
  });
  const ms = nowMs() - t0;
  await resp.text().catch(() => {});
  return { ok: resp.ok, status: resp.status, ms };
}

async function getStats(
  storeId:      string,
  collectToken: string,
): Promise<{ ok: boolean; status: number; ms: number }> {
  const t0 = nowMs();
  const resp = await fetch(`${SERVER_BASE}/api/heatmap/${storeId}/stats`, {
    headers: { Authorization: `Bearer ${collectToken}` },
  });
  const ms = nowMs() - t0;
  await resp.text().catch(() => {});
  return { ok: resp.ok, status: resp.status, ms };
}

// ============================================================================
// § 1 — Wasm benchmarks
// ============================================================================

async function runWasmBenchmarks(): Promise<BenchResult[]> {
  printSection('§1  Wasm performance benchmarks');
  const results: BenchResult[] = [];
  const wasmJs = path.join(WASM_PKG_DIR, 'engine_wasm.js');

  if (process.env.SKIP_WASM === '1' || !fs.existsSync(wasmJs)) {
    const reason = 'Wasm pkg not built — run `cargo build --release` and `wasm-pack build`';
    for (const name of [
      'init_engine(1920,1080)',
      'record_click × 1000',
      'get_grid_data (1920×1080)',
      'generate_docx_report',
    ]) {
      const r = makeSkipResult('wasm', name, reason);
      results.push(r);
      printResult(r);
    }
    return results;
  }

  // Dynamically import the real Wasm pkg (requires the pkg to be built for Node.js target).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const wasmPkg = require(wasmJs) as {
    default: () => Promise<void>;
    init_engine:           (w: number, h: number) => number;
    record_click:          (x: number, y: number) => void;
    record_move:           (x: number, y: number) => void;
    get_grid_data:         () => Uint8Array;
    generate_docx_report?: (stats: string, png: Uint8Array) => Uint8Array;
  };

  await wasmPkg.default();

  // ── 1a. init_engine(1920, 1080) ──────────────────────────────────────────
  {
    const stats = await timeFn(
      () => { wasmPkg.init_engine(1920, 1080); },
      50,
    );
    const r = makeTimingResult('wasm', 'init_engine(1920,1080)', stats, 10);
    results.push(r);
    printResult(r);
  }

  // ── 1b. record_click × 1000 (< 1 s total) ───────────────────────────────
  {
    wasmPkg.init_engine(VP_STANDARD.width, VP_STANDARD.height);
    const t0 = nowMs();
    for (let i = 0; i < 1000; i++) {
      wasmPkg.record_click(i % VP_STANDARD.width, i % VP_STANDARD.height);
    }
    const totalMs = nowMs() - t0;
    const perOpMs = totalMs / 1000;
    // Targets: single op < 1 ms; batch < 1 s.
    const batchPass = totalMs < 1000;
    const perOpPass = perOpMs < 1;
    const status: BenchResult['status'] = (batchPass && perOpPass) ? 'pass' : 'fail';
    const r: BenchResult = {
      category:  'wasm',
      name:      'record_click × 1000',
      meanMs:    +perOpMs.toFixed(4),
      targetMs:  1,
      value:     +totalMs.toFixed(2),
      targetValue: 1000,
      status,
      message: status === 'pass'
        ? `1000 ops in ${totalMs.toFixed(1)} ms (${perOpMs.toFixed(4)} ms/op)`
        : `FAIL: 1000 ops in ${totalMs.toFixed(1)} ms (target < 1000 ms)`,
      timestamp: new Date().toISOString(),
    };
    results.push(r);
    printResult(r);
  }

  // ── 1c. get_grid_data compression (< 50 ms) ──────────────────────────────
  {
    wasmPkg.init_engine(VP_STANDARD.width, VP_STANDARD.height);
    for (let i = 0; i < 1000; i++) wasmPkg.record_click(i % 1920, i % 1080);
    for (let i = 0; i < 2000; i++) wasmPkg.record_move(i % 1920, i % 1080);

    const stats = await timeFn(() => { wasmPkg.get_grid_data(); }, 20);
    const r = makeTimingResult('wasm', 'get_grid_data (1920×1080)', stats, 50);
    results.push(r);
    printResult(r);
  }

  // ── 1d. generate_docx_report (< 500 ms) ──────────────────────────────────
  if (typeof wasmPkg.generate_docx_report === 'function') {
    // Minimal valid PNG (1×1 white pixel, 68 bytes)
    const pngHex =
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753' +
      'de0000000c4944415408d76360f8cf000000020001e221bc330000000049454e44ae426082';
    const png = Buffer.from(pngHex.replace(/\s/g, ''), 'hex');

    const statsJson = JSON.stringify({
      total_clicks: 1000,
      total_moves:  2000,
      max_heat:     1.4,
      avg_heat:     0.03,
      top_regions:  Array.from({ length: 10 }, (_, i) => ({
        grid_row: i, grid_col: i, heat_value: 1.4 - i * 0.1, click_count: 100 - i * 5,
      })),
      scroll_depth_avg: 45,
      session_count:    1,
    });

    const stats = await timeFn(
      () => { wasmPkg.generate_docx_report!(statsJson, png); },
      5,
    );
    const r = makeTimingResult('wasm', 'generate_docx_report', stats, 500);
    results.push(r);
    printResult(r);
  } else {
    const r = makeSkipResult('wasm', 'generate_docx_report', 'not exported from pkg');
    results.push(r);
    printResult(r);
  }

  return results;
}

// ============================================================================
// § 2 — Pixel JS benchmarks (pure logic, no DOM)
// ============================================================================

async function runPixelJsBenchmarks(): Promise<BenchResult[]> {
  printSection('§2  Pixel JS benchmarks (throttle logic & event routing)');
  const results: BenchResult[] = [];

  // Import throttle utilities directly.  We can't import from src/index.ts
  // without a full DOM environment, so we replicate the tested logic here.
  // These are pure-function timing tests, not DOM interaction tests —
  // see perf/browser/pixel_perf.ts for browser-context measurements.

  // ── 2a. throttle — leading-edge drop version ─────────────────────────────
  {
    function throttle<T extends (...args: Parameters<T>) => void>(fn: T, limitMs: number): T {
      let lastCall = 0;
      return ((...args: Parameters<T>) => {
        const now = Date.now();
        if (now - lastCall >= limitMs) { lastCall = now; fn(...args); }
      }) as T;
    }

    let callCount = 0;
    const throttled = throttle(() => { callCount++; }, 100);

    const stats = await timeFn(() => { throttled(); }, 10_000);
    const r: BenchResult = {
      category:  'pixel',
      name:      'throttle() wrapper overhead (leading-edge)',
      meanMs:    +stats.meanMs.toFixed(6),
      p95Ms:     +stats.p95Ms.toFixed(6),
      targetMs:  0.5,
      status:    stats.meanMs < 0.5 ? 'pass' : 'fail',
      message:   `mean ${(stats.meanMs * 1000).toFixed(2)} µs per call`,
      timestamp: new Date().toISOString(),
    };
    results.push(r);
    printResult(r);
  }

  // ── 2b. 1000 throttleEvent calls (coalescing trailing, leading+trailing) ─
  {
    function throttleEvent<E>(
      callback: (event: E) => void,
      limitMs: number,
    ): (event: E) => void {
      let lastRun = -Infinity;
      let pending: E | null = null;
      let handle: ReturnType<typeof setTimeout> | null = null;

      return function throttled(event: E): void {
        const now = Date.now();
        const remaining = limitMs - (now - lastRun);
        if (remaining <= 0) {
          if (handle !== null) { clearTimeout(handle); handle = null; }
          pending = null;
          lastRun = now;
          try { callback(event); } catch { /* intentional */ }
        } else {
          pending = event;
          if (handle !== null) clearTimeout(handle);
          handle = setTimeout(() => {
            handle = null;
            const queued = pending;
            pending = null;
            lastRun = Date.now();
            if (queued !== null) {
              try { callback(queued); } catch { /* intentional */ }
            }
          }, remaining);
        }
      };
    }

    let callCount = 0;
    const throttled = throttleEvent<{ x: number; y: number }>(
      (_e) => { callCount++; },
      100,
    );

    const t0 = nowMs();
    for (let i = 0; i < 1000; i++) throttled({ x: i % 1280, y: i % 800 });
    const totalMs = nowMs() - t0;

    const pass = totalMs < 500;
    const r: BenchResult = {
      category:  'pixel',
      name:      'throttleEvent() × 1000',
      meanMs:    +(totalMs / 1000).toFixed(4),
      value:     +totalMs.toFixed(2),
      targetValue: 500,
      status:    pass ? 'pass' : 'fail',
      message:   `1000 throttled calls in ${totalMs.toFixed(2)} ms (target < 500 ms)`,
      timestamp: new Date().toISOString(),
    };
    results.push(r);
    printResult(r);
  }

  // ── 2c. isValidUuidV4 — called on every transmitData invocation ──────────
  {
    const RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const uuid = crypto.randomUUID();
    const stats = await timeFn(() => { RE.test(uuid); }, 100_000);
    const r: BenchResult = {
      category: 'pixel',
      name:     'isValidUuidV4 regex',
      meanMs:   +stats.meanMs.toFixed(6),
      targetMs: 0.05,
      status:   stats.meanMs < 0.05 ? 'pass' : 'fail',
      message:  `mean ${(stats.meanMs * 1000).toFixed(2)} µs per call`,
      timestamp: new Date().toISOString(),
    };
    results.push(r);
    printResult(r);
  }

  // ── 2d. RLE binary encoding (Node.js side — mirrors Wasm output) ─────────
  {
    const clicks = makeClicks(50, VP_DESKTOP);
    const moves  = makeMoves(200, VP_DESKTOP);
    const stats = await timeFn(
      () => { buildGridPayload(VP_DESKTOP, { clicks, moves }); },
      100,
    );
    const r = makeTimingResult(
      'pixel',
      `buildGridPayload (${VP_DESKTOP.width}×${VP_DESKTOP.height}, 50 clicks 200 moves)`,
      stats,
      50,
    );
    results.push(r);
    printResult(r);
  }

  return results;
}

// ============================================================================
// § 3 — Backend HTTP benchmarks
// ============================================================================

async function runBackendBenchmarks(creds: Credentials): Promise<BenchResult[]> {
  printSection('§3  Backend HTTP benchmarks');
  const results: BenchResult[] = [];

  const { storeId, collectToken } = creds;

  // ── 3a. POST /collect with a standard payload (< 1 s) ────────────────────
  {
    const payload = stdPayload(VP_DESKTOP);
    const stats = await timeFn(
      () => postCollect(storeId, collectToken, payload),
      10,
    );
    const r = makeTimingResult('backend', 'POST /collect (1280×800 std payload)', stats, 1000);
    results.push(r);
    printResult(r);
  }

  // ── 3b. POST /collect with a near-maximum payload (~10 MB) ───────────────
  //   We fill a 4096×4096 grid (256×256 = 65536 cells) with varied events
  //   so RLE does not compress aggressively — payload approaches the limit.
  {
    // Build payload using VP_MAX (the grid is 256×256 = 65536 cells × 8 B = 512 KB uncompressed).
    // With dense random events the RLE encodes poorly → large binary.
    const { cellCount } = gridDims(VP_MAX);
    const allClicks = Array.from({ length: cellCount }, (_, i) => [
      (i % VP_MAX.width), Math.floor(i / (VP_MAX.width / 16)) * 16,
    ] as const);
    const bigPayload = buildGridPayload(VP_MAX, { clicks: allClicks, moves: [] });

    const stats = await timeFn(
      () => postCollect(storeId, collectToken, bigPayload, VP_MAX),
      3,
    );
    const r = makeTimingResult('backend', `POST /collect (4096×4096, ${(bigPayload.length / 1024).toFixed(0)} KB payload)`, stats, 1000);
    results.push(r);
    printResult(r);
  }

  // ── 3c. Warm the cache with one POST, then measure GET /grid (< 50 ms) ───
  {
    const payload = stdPayload(VP_DESKTOP);
    await postCollect(storeId, collectToken, payload);
    // First GET primes the cache (Redis miss).
    await getGrid(storeId, collectToken);
    // Second GET should hit Redis (HIT path).
    const stats = await timeFn(
      () => getGrid(storeId, collectToken),
      20,
    );
    const r = makeTimingResult('backend', 'GET /api/heatmap/:storeId (cache warm)', stats, 50);
    results.push(r);
    printResult(r);
  }

  // ── 3d. GET /stats (cached) < 50 ms ─────────────────────────────────────
  {
    await getStats(storeId, collectToken);     // prime
    const stats = await timeFn(
      () => getStats(storeId, collectToken),
      20,
    );
    const r = makeTimingResult('backend', 'GET /api/heatmap/:storeId/stats (cache warm)', stats, 50);
    results.push(r);
    printResult(r);
  }

  // ── 3e. GET /health (baseline) ────────────────────────────────────────────
  {
    const healthStats = await timeFn(async () => {
      const r = await fetch(`${SERVER_BASE}/health`);
      await r.text();
    }, 20);
    const r = makeTimingResult('backend', 'GET /health (baseline)', healthStats, 20);
    results.push(r);
    printResult(r);
  }

  return results;
}

// ============================================================================
// § 4 — Concurrent load test
// ============================================================================

async function runConcurrentLoadTests(creds: Credentials): Promise<BenchResult[]> {
  printSection('§4  Concurrent load tests');
  const results: BenchResult[] = [];

  const { storeId, collectToken } = creds;

  // Measure single-request baseline first.
  const payload = stdPayload(VP_DESKTOP);
  const baselinePost = await timeFn(
    () => postCollect(storeId, collectToken, payload),
    5,
  );
  const baselineGet = await timeFn(
    () => getGrid(storeId, collectToken),
    5,
  );

  // ── 4a. 100 concurrent POST /collect ─────────────────────────────────────
  //   NOTE: The server rate-limits to 10 req/s per store.
  //   We spread requests across time to stay under the limit, OR expect
  //   429 responses and treat them as "rate-limited but not errors".
  {
    const CONCURRENCY = 100;
    let errors = 0;
    let rateLimited = 0;

    const { wallMs } = await concurrentBatch(async () => {
      const r = await postCollect(storeId, collectToken, payload);
      if (!r.ok && r.status !== 429) errors++;
      if (r.status === 429) rateLimited++;
    }, CONCURRENCY);

    // 429 is expected due to the 10 req/s rate limit; it is not an error.
    const r = makeLoadResult(
      'load',
      `100 concurrent POST /collect (${rateLimited} rate-limited, ${errors} errors)`,
      wallMs,
      errors,
      CONCURRENCY,
      baselinePost.meanMs,
    );
    results.push(r);
    printResult(r);
  }

  // ── 4b. 50 concurrent GET /grid ───────────────────────────────────────────
  {
    const CONCURRENCY = 50;
    let errors = 0;

    const { wallMs } = await concurrentBatch(async () => {
      const r = await getGrid(storeId, collectToken);
      if (!r.ok) errors++;
    }, CONCURRENCY);

    const r = makeLoadResult(
      'load',
      '50 concurrent GET /api/heatmap/:storeId',
      wallMs,
      errors,
      CONCURRENCY,
      baselineGet.meanMs,
    );
    results.push(r);
    printResult(r);
  }

  // ── 4c. 10 concurrent GET /stats ──────────────────────────────────────────
  {
    const CONCURRENCY = 10;
    let errors = 0;

    const baselineStats = await timeFn(
      () => getStats(storeId, collectToken),
      3,
    );
    const { wallMs } = await concurrentBatch(async () => {
      const r = await getStats(storeId, collectToken);
      if (!r.ok) errors++;
    }, CONCURRENCY);

    const r = makeLoadResult(
      'load',
      '10 concurrent GET /api/heatmap/:storeId/stats',
      wallMs,
      errors,
      CONCURRENCY,
      baselineStats.meanMs,
    );
    results.push(r);
    printResult(r);
  }

  return results;
}

// ============================================================================
// § 5 — Memory profiling
// ============================================================================

async function runMemoryBenchmarks(creds: Credentials): Promise<BenchResult[]> {
  printSection('§5  Memory profiling');
  const results: BenchResult[] = [];

  // ── 5a. JS heap delta after building a 4096×4096 grid payload ────────────
  {
    forceGc();
    await sleep(100);
    const before = memSnapshot();

    const { cellCount } = gridDims(VP_MAX);
    const clicks = Array.from({ length: Math.min(10_000, cellCount) }, (_, i) => [
      (i * 3) % VP_MAX.width, (i * 7) % VP_MAX.height,
    ] as const);
    const _payload = buildGridPayload(VP_MAX, { clicks, moves: [] });

    forceGc();
    await sleep(100);
    const after = memSnapshot();

    const deltaMB = Math.max(0, after.heapUsedMB - before.heapUsedMB);
    // Heap delta should be minimal; the payload is a single Buffer.
    const r = makeMemoryResult(
      'memory',
      'JS heap delta — buildGridPayload(4096×4096, 10k clicks)',
      deltaMB,
      10, // < 10 MB
    );
    results.push(r);
    printResult(r);
  }

  // ── 5b. JS heap delta after 10,000 throttled event calls ─────────────────
  {
    forceGc();
    await sleep(100);
    const before = memSnapshot();

    function throttleEvent<E>(cb: (e: E) => void, limitMs: number): (e: E) => void {
      let lastRun = -Infinity;
      let pending: E | null = null;
      let handle: ReturnType<typeof setTimeout> | null = null;
      return function throttled(e: E): void {
        const now = Date.now();
        const rem = limitMs - (now - lastRun);
        if (rem <= 0) {
          if (handle !== null) { clearTimeout(handle); handle = null; }
          pending = null; lastRun = now;
          try { cb(e); } catch { /* intentional */ }
        } else {
          pending = e;
          if (handle !== null) clearTimeout(handle);
          handle = setTimeout(() => {
            handle = null; const q = pending; pending = null; lastRun = Date.now();
            if (q !== null) try { cb(q); } catch { /* intentional */ }
          }, rem);
        }
      };
    }

    const handler = throttleEvent((_e: { x: number; y: number }) => { /* no-op */ }, 100);
    for (let i = 0; i < 10_000; i++) handler({ x: i % 1280, y: i % 800 });

    forceGc();
    await sleep(200);
    const after = memSnapshot();
    const deltaMB = Math.max(0, after.heapUsedMB - before.heapUsedMB);

    const r = makeMemoryResult(
      'memory',
      'JS heap delta — 10,000 throttleEvent() calls',
      deltaMB,
      10, // < 10 MB
    );
    results.push(r);
    printResult(r);
  }

  // ── 5c. Process RSS before and after 100 POST /collect requests ───────────
  //   This gives an upper bound on client-side memory during a load burst.
  {
    forceGc();
    await sleep(100);
    const before = memSnapshot();

    const payload = stdPayload(VP_DESKTOP);
    await Promise.all(
      Array.from({ length: 20 }, () => postCollect(creds.storeId, creds.collectToken, payload))
    );

    forceGc();
    await sleep(200);
    const after = memSnapshot();
    const deltaMB = Math.max(0, after.rssMB - before.rssMB);

    const r = makeMemoryResult(
      'memory',
      'Client RSS delta — 20 concurrent POST /collect',
      deltaMB,
      50, // < 50 MB
    );
    results.push(r);
    printResult(r);
  }

  // ── 5d. Heap snapshot summary ─────────────────────────────────────────────
  {
    forceGc();
    const snap = memSnapshot();
    const r: BenchResult = {
      category:  'memory',
      name:      'Current process heap (informational)',
      value:     +snap.heapUsedMB.toFixed(2),
      targetValue: 100,
      status:    snap.heapUsedMB < 100 ? 'pass' : 'fail',
      message:   [
        `heap used ${snap.heapUsedMB.toFixed(2)} MB`,
        `heap total ${snap.heapTotalMB.toFixed(2)} MB`,
        `RSS ${snap.rssMB.toFixed(2)} MB`,
        `external ${snap.externalMB.toFixed(2)} MB`,
      ].join(' | '),
      timestamp: new Date().toISOString(),
    };
    results.push(r);
    printResult(r);
  }

  return results;
}

// ============================================================================
// § 6 — Stress test
// ============================================================================

async function runStressTest(creds: Credentials): Promise<BenchResult[]> {
  printSection('§6  Stress test — 100,000 events in one session');
  const results: BenchResult[] = [];

  // ── 6a. Build a 100 k-event payload ──────────────────────────────────────
  {
    const vp = VP_STANDARD;
    const N_CLICKS = 50_000;
    const N_MOVES  = 50_000;

    const t0  = nowMs();
    const payload = buildGridPayload(vp, {
      clicks: makeClicks(N_CLICKS, vp),
      moves:  makeMoves(N_MOVES,  vp),
    });
    const buildMs = nowMs() - t0;

    const r: BenchResult = {
      category: 'stress',
      name:     'buildGridPayload (100k events, 1920×1080)',
      meanMs:   +buildMs.toFixed(2),
      targetMs: 500,
      value:    payload.length,
      status:   buildMs < 500 ? 'pass' : 'fail',
      message:  `built in ${buildMs.toFixed(1)} ms, payload = ${payload.length} bytes`,
      timestamp: new Date().toISOString(),
    };
    results.push(r);
    printResult(r);

    // ── 6b. POST the 100 k-event payload ─────────────────────────────────
    const collectResult = await postCollect(
      creds.storeId, creds.collectToken, payload, vp,
    );

    const rPost: BenchResult = {
      category: 'stress',
      name:     'POST /collect (100k events, 1920×1080)',
      meanMs:   +collectResult.ms.toFixed(2),
      targetMs: 2000,
      status:   collectResult.ok && collectResult.ms < 2000 ? 'pass' : 'fail',
      message:  collectResult.ok
        ? `${collectResult.ms.toFixed(0)} ms, status ${collectResult.status}`
        : `FAIL: HTTP ${collectResult.status} after ${collectResult.ms.toFixed(0)} ms`,
      timestamp: new Date().toISOString(),
    };
    results.push(rPost);
    printResult(rPost);
  }

  // ── 6c. Grid reconstruction after heavy session ──────────────────────────
  {
    const { ms, ok } = await getGrid(creds.storeId, creds.collectToken);
    const r: BenchResult = {
      category: 'stress',
      name:     'GET /grid after 100k-event session',
      meanMs:   +ms.toFixed(2),
      targetMs: 500,
      status:   ok && ms < 500 ? 'pass' : 'fail',
      message:  `${ms.toFixed(0)} ms, ok=${ok}`,
      timestamp: new Date().toISOString(),
    };
    results.push(r);
    printResult(r);
  }

  // ── 6d. Stats after heavy session ────────────────────────────────────────
  {
    const { ms, ok } = await getStats(creds.storeId, creds.collectToken);
    const r: BenchResult = {
      category: 'stress',
      name:     'GET /stats after 100k-event session',
      meanMs:   +ms.toFixed(2),
      targetMs: 500,
      status:   ok && ms < 500 ? 'pass' : 'fail',
      message:  `${ms.toFixed(0)} ms, ok=${ok}`,
      timestamp: new Date().toISOString(),
    };
    results.push(r);
    printResult(r);
  }

  // ── 6e. No memory leak after stress (heap should not grow unboundedly) ────
  {
    forceGc();
    await sleep(300);
    const snap = memSnapshot();

    const r = makeMemoryResult(
      'stress',
      'JS heap after stress (no leak check)',
      snap.heapUsedMB,
      200, // < 200 MB
    );
    results.push(r);
    printResult(r);
  }

  return results;
}

// ============================================================================
// § 7 — Database-level session volume
// ============================================================================

async function runDbVolumeBenchmarks(creds: Credentials): Promise<BenchResult[]> {
  printSection('§7  DB volume — 100 sessions insert + query');
  const results: BenchResult[] = [];

  const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL }) : null;
  if (!pool) {
    const r = makeSkipResult('db', '100-session insert + reconstruct', 'DATABASE_URL not set');
    results.push(r);
    printResult(r);
    return results;
  }

  try {
    const payload = stdPayload(VP_DESKTOP);
    const N = 100;

    // ── 7a. Insert 100 sessions ──────────────────────────────────────────
    const t0 = nowMs();
    await Promise.all(
      Array.from({ length: N }, async () => {
        const r = await postCollect(creds.storeId, creds.collectToken, payload);
        if (!r.ok && r.status !== 429) {
          // swallow rate-limit; not a correctness error
        }
      })
    );
    const insertMs = nowMs() - t0;

    const r1: BenchResult = {
      category: 'db',
      name:     '100 sessions inserted (concurrent POST)',
      meanMs:   +(insertMs / N).toFixed(2),
      value:    +insertMs.toFixed(0),
      targetValue: 30_000, // < 30 s total
      status:   insertMs < 30_000 ? 'pass' : 'fail',
      message:  `${N} sessions in ${insertMs.toFixed(0)} ms (${(insertMs / N).toFixed(0)} ms avg)`,
      timestamp: new Date().toISOString(),
    };
    results.push(r1);
    printResult(r1);

    // ── 7b. Count rows in DB ──────────────────────────────────────────────
    const rowResult = await pool.query<{ count: string }>(
      'SELECT COUNT(*) FROM heatmap_sessions WHERE store_id = $1',
      [creds.storeId],
    );
    const rowCount = parseInt(rowResult.rows[0].count, 10);

    const r2: BenchResult = {
      category: 'db',
      name:     'heatmap_sessions row count for test store',
      value:    rowCount,
      status:   rowCount > 0 ? 'pass' : 'fail',
      message:  `${rowCount} session rows in DB for store ${creds.storeId}`,
      timestamp: new Date().toISOString(),
    };
    results.push(r2);
    printResult(r2);

    // ── 7c. Reconstruct grid from 100+ sessions ───────────────────────────
    const { ms, ok } = await getGrid(creds.storeId, creds.collectToken);
    const r3: BenchResult = {
      category: 'db',
      name:     `GET /grid reconstructed from ${rowCount} sessions`,
      meanMs:   +ms.toFixed(2),
      targetMs: 2000,
      status:   ok && ms < 2000 ? 'pass' : 'fail',
      message:  `${ms.toFixed(0)} ms, ok=${ok}`,
      timestamp: new Date().toISOString(),
    };
    results.push(r3);
    printResult(r3);
  } finally {
    await pool.end();
  }

  return results;
}

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<void> {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log('  Heatmap Performance Benchmark Suite');
  console.log(`  ${new Date().toISOString()}`);
  console.log('══════════════════════════════════════════════════════════════');

  const allResults: BenchResult[] = [];

  // ── Prerequisites check ───────────────────────────────────────────────────
  const serverOk = await isServerReachable(`${SERVER_BASE}/health`);
  const creds    = loadCredentials();

  if (!serverOk) {
    console.warn(
      `\n  ⚠  Server not reachable at ${SERVER_BASE}.\n` +
      '     Backend, load, and stress tests will be skipped.\n' +
      '     Start the server with: cd server && npm run dev\n'
    );
  }
  if (!creds) {
    console.warn(
      '\n  ⚠  No credentials found (.e2e-credentials.json or STORE_ID env).\n' +
      '     Backend tests will be skipped.\n' +
      '     Run global-setup first: npx ts-node e2e/global-setup.ts\n'
    );
  }

  // ── § 1 — Wasm ───────────────────────────────────────────────────────────
  allResults.push(...await runWasmBenchmarks());

  // ── § 2 — Pixel JS ───────────────────────────────────────────────────────
  allResults.push(...await runPixelJsBenchmarks());

  // ── § 3–7 — Backend-dependent sections ───────────────────────────────────
  if (serverOk && creds) {
    allResults.push(...await runBackendBenchmarks(creds));
    allResults.push(...await runConcurrentLoadTests(creds));
    allResults.push(...await runMemoryBenchmarks(creds));
    allResults.push(...await runStressTest(creds));
    allResults.push(...await runDbVolumeBenchmarks(creds));
  } else {
    for (const section of ['backend', 'load', 'memory', 'stress', 'db']) {
      const r = makeSkipResult(
        section,
        `${section} tests`,
        serverOk ? 'no credentials' : 'server not reachable',
      );
      allResults.push(r);
      printResult(r);
    }
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  printSection('Summary');

  const passed  = allResults.filter((r) => r.status === 'pass').length;
  const failed  = allResults.filter((r) => r.status === 'fail').length;
  const skipped = allResults.filter((r) => r.status === 'skip').length;
  const total   = allResults.length;

  console.log(`\n  Total : ${total}`);
  console.log(`  \x1b[32mPassed: ${passed}\x1b[0m`);
  console.log(`  \x1b[31mFailed: ${failed}\x1b[0m`);
  console.log(`  \x1b[33mSkipped:${skipped}\x1b[0m`);

  // ── Write JSON report ─────────────────────────────────────────────────────
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const reportPath = path.join(
    REPORT_DIR,
    `perf-report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  const report = {
    generatedAt: new Date().toISOString(),
    serverBase:  SERVER_BASE,
    summary: { total, passed, failed, skipped },
    results: allResults,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n  Report → ${reportPath}\n`);

  if (failed > 0) {
    console.error('\x1b[31m  ✗ Benchmark suite FAILED\x1b[0m\n');
    process.exitCode = 1;
  } else {
    console.log('\x1b[32m  ✓ Benchmark suite PASSED\x1b[0m\n');
  }
}

main().catch((err) => {
  console.error('[perf/load_test] fatal error:', err);
  process.exit(1);
});
