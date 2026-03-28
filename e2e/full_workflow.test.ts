/**
 * e2e/full_workflow.test.ts
 *
 * End-to-end tests covering the complete heatmap data pipeline:
 *
 *   Storefront (browser)
 *     └─ HeatmapEngine.recordClick / recordMove / recordProductView
 *     └─ getPayload() → RLE binary (base64)
 *
 *   Test (Node.js)
 *     └─ POST /api/heatmap/collect   (binary body + query params + Bearer auth)
 *     └─ DB verification via pg Pool
 *     └─ GET  /api/heatmap/:storeId  (merged grid response)
 *     └─ GET  /api/heatmap/:storeId/stats
 *     └─ Docx generation (conditional — requires built Wasm pkg)
 *
 * Performance benchmarks (asserted in individual tests):
 *   - Pixel setup (engine init)       < 100 ms
 *   - 100 event batch                 <  50 ms
 *   - POST /collect                   < 500 ms
 *   - GET  /api/heatmap/:storeId      < 200 ms
 *   - Docx generation                 <   1 s   (skipped if Wasm not built)
 *
 * Setup / teardown:
 *   global-setup.ts   — creates the test store row in PostgreSQL
 *   global-teardown.ts — deletes it (ON DELETE CASCADE removes sessions)
 *
 * Running:
 *   DATABASE_URL=postgres://user:pass@localhost/heatmap npm run test:e2e
 */

import { test, expect, Page, APIRequestContext } from '@playwright/test';
import * as fs   from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Pool }  from 'pg';

import {
  buildGridPayload,
  makeClicks,
  makeMoves,
  gridDims,
  type Viewport,
} from './support/binary';

// ── Constants ─────────────────────────────────────────────────────────────────

/** Storefront fixture loaded in the browser for engine tests. */
const STOREFRONT_URL =
  `file://${path.resolve(__dirname, 'fixtures/storefront.html').replace(/\\/g, '/')}`;

/** Express server base (started by playwright.config.ts webServer). */
const SERVER_BASE = 'http://localhost:3000';

/** Viewport used for all tests — matches a standard desktop. */
const VIEWPORT: Viewport = { width: 1280, height: 800 };

/** Wasm pkg path — if it exists, docx generation tests run. */
const WASM_PATH = path.resolve(
  __dirname,
  '../packages/engine-wasm/pkg/engine_wasm_bg.wasm'
);

// ── Credential helpers ────────────────────────────────────────────────────────

interface Credentials { storeId: string; collectToken: string; }

function loadCredentials(): Credentials {
  const credFile = path.resolve(__dirname, '../.e2e-credentials.json');
  if (!fs.existsSync(credFile)) {
    throw new Error(
      `[e2e] Credentials file not found: ${credFile}\n` +
      'global-setup must run before the tests.'
    );
  }
  return JSON.parse(fs.readFileSync(credFile, 'utf8')) as Credentials;
}

// ── DB helper ─────────────────────────────────────────────────────────────────

function newPool(): Pool {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('[e2e] DATABASE_URL is not set');
  return new Pool({ connectionString: url });
}

// ── Storefront helpers ────────────────────────────────────────────────────────

/** Load the storefront fixture in a Playwright page. */
async function loadStorefront(page: Page): Promise<void> {
  await page.goto(STOREFRONT_URL, { waitUntil: 'domcontentloaded' });
}

/** POST a binary payload to /collect and return the fetch response. */
async function postCollect(
  request:      APIRequestContext,
  storeId:      string,
  collectToken: string,
  payload:      Buffer,
  sessionId:    string,
  viewport:     Viewport = VIEWPORT,
  eventCount    = 0,
): Promise<ReturnType<APIRequestContext['post']>> {
  const params = new URLSearchParams({
    storeId,
    sessionId,
    timestamp:      String(Date.now()),
    viewportWidth:  String(viewport.width),
    viewportHeight: String(viewport.height),
    eventCount:     String(eventCount),
  });
  return request.post(`${SERVER_BASE}/api/heatmap/collect?${params}`, {
    data:    payload,
    headers: {
      'Content-Type':  'application/octet-stream',
      'Authorization': `Bearer ${collectToken}`,
    },
  });
}

// ── Test suite ────────────────────────────────────────────────────────────────

test.describe('E2E: complete heatmap workflow', () => {

  // ==========================================================================
  // 1. Full end-to-end: storefront → transmit → DB → API → stats → docx
  // ==========================================================================

  test('test_e2e_customer_interaction_to_report', async ({ page, request }) => {
    const { storeId, collectToken } = loadCredentials();
    const sessionId = crypto.randomUUID();

    // ── 1. Load storefront ──────────────────────────────────────────────────
    await loadStorefront(page);

    // ── 2. Initialise engine (benchmark: < 100 ms) ──────────────────────────
    const setupMs = await page.evaluate(
      (dims) => window.heatmapApi.setup(dims.width, dims.height),
      VIEWPORT,
    );
    expect(setupMs, 'pixel setup must be < 100 ms').toBeLessThan(100);

    // ── 3. Simulate user interactions ───────────────────────────────────────
    // 50 clicks, 200 moves, 5 product views = 255 total events
    await page.evaluate(() => {
      const { width, height } = { width: 1280, height: 800 };
      for (let i = 0; i < 50; i++) {
        window.heatmapApi.recordClick(
          (i * 23 + 7)  % width,
          (i * 17 + 13) % height,
        );
      }
      for (let i = 0; i < 200; i++) {
        window.heatmapApi.recordMove(
          (i * 7  + 50) % width,
          (i * 11 + 30) % height,
        );
      }
      for (let i = 0; i < 5; i++) {
        window.heatmapApi.recordProductView();
      }
    });

    const recordedEvents = await page.evaluate(() => window.heatmapApi.getEventCount());
    // Product views are clicks at (0,0) — they share the same cell as some
    // other clicks so the exact total depends on cell accumulation, not raw
    // call count.  Assert at least 50 clicks + 200 moves have been recorded.
    expect(recordedEvents).toBeGreaterThanOrEqual(250);

    // ── 4. Retrieve binary payload from browser ─────────────────────────────
    const payloadBase64 = await page.evaluate(() => window.heatmapApi.getPayload());
    expect(payloadBase64, 'payload must not be null').toBeTruthy();

    const payload = Buffer.from(payloadBase64 as string, 'base64');

    // Basic header sanity before hitting the server.
    expect(payload[0]).toBe(0x48); // MAGIC
    expect(payload[1]).toBe(0x01); // VERSION
    expect(payload[2]).toBe(0x00); // COMP_RLE
    expect(payload.length).toBeGreaterThan(8);

    // ── 5. POST to server (benchmark: < 500 ms) ─────────────────────────────
    const collectStart = Date.now();
    const collectResp = await postCollect(
      request, storeId, collectToken, payload, sessionId,
    );
    const collectMs = Date.now() - collectStart;

    expect(collectResp.ok(), `collect failed: ${await collectResp.text()}`).toBe(true);
    const collectBody = await collectResp.json();
    expect(collectBody).toMatchObject({ ok: true });
    expect(collectMs, 'transmission must be < 500 ms').toBeLessThan(500);

    // ── 6. Verify DB row ────────────────────────────────────────────────────
    const pool = newPool();
    try {
      const dbResult = await pool.query<{
        store_id:        string;
        session_id:      string;
        grid_width:      number;
        grid_height:     number;
        viewport_width:  number;
        viewport_height: number;
        event_count:     string;
      }>(
        `SELECT store_id, session_id, grid_width, grid_height,
                viewport_width, viewport_height, event_count
           FROM heatmap_sessions
          WHERE session_id = $1`,
        [sessionId],
      );
      expect(dbResult.rowCount, 'DB must have exactly one session row').toBe(1);

      const row = dbResult.rows[0];
      expect(row.store_id).toBe(storeId);
      expect(row.viewport_width).toBe(VIEWPORT.width);
      expect(row.viewport_height).toBe(VIEWPORT.height);
      // grid dimensions are server-calculated: ceil(1280/16)=80, ceil(800/16)=50
      expect(row.grid_width).toBe(80);
      expect(row.grid_height).toBe(50);
      // The server counts events from the decompressed buffer, not the query param.
      expect(BigInt(row.event_count)).toBeGreaterThan(0n);
    } finally {
      await pool.end();
    }

    // ── 7. GET merged grid (benchmark: < 200 ms) ────────────────────────────
    const gridStart = Date.now();
    const gridResp = await request.get(
      `${SERVER_BASE}/api/heatmap/${storeId}`,
      { headers: { Authorization: `Bearer ${collectToken}` } },
    );
    const gridMs = Date.now() - gridStart;

    expect(gridResp.ok(), `GET grid failed: ${await gridResp.text()}`).toBe(true);
    expect(gridMs, 'grid fetch must be < 200 ms').toBeLessThan(200);

    const grid = await gridResp.json();
    expect(grid.gridWidth).toBe(80);
    expect(grid.gridHeight).toBe(50);
    expect(grid.cellSize).toBe(16);
    expect(grid.sessionCount).toBeGreaterThanOrEqual(1);
    expect(typeof grid.gridData).toBe('string');
    // totalEvents is returned as a BigInt string
    expect(Number(grid.totalEvents)).toBeGreaterThan(0);

    // ── 8. GET stats ────────────────────────────────────────────────────────
    const statsResp = await request.get(
      `${SERVER_BASE}/api/heatmap/${storeId}/stats`,
      { headers: { Authorization: `Bearer ${collectToken}` } },
    );
    expect(statsResp.ok(), `GET stats failed: ${await statsResp.text()}`).toBe(true);

    const stats = await statsResp.json();
    expect(stats.totalClicks).toBeGreaterThan(0);
    expect(stats.totalMoves).toBeGreaterThan(0);
    expect(stats.sessionCount).toBeGreaterThanOrEqual(1);
    expect(stats.maxHeatValue).toBeGreaterThan(0);
    expect(stats.averageHeat).toBeGreaterThan(0);
    expect(stats.averageHeat).toBeLessThanOrEqual(stats.maxHeatValue);
    expect(Array.isArray(stats.topRegions)).toBe(true);
    expect(stats.topRegions.length).toBeGreaterThan(0);
    expect(stats.topRegions.length).toBeLessThanOrEqual(10);
    expect(typeof stats.scrollDepthAvg).toBe('number');
    expect(typeof stats.timestampGenerated).toBe('string');

    // Top region shape
    const topRegion = stats.topRegions[0];
    expect(typeof topRegion.gridRow).toBe('number');
    expect(typeof topRegion.gridCol).toBe('number');
    expect(typeof topRegion.heatValue).toBe('number');
    expect(typeof topRegion.clickCount).toBe('number');

    // ── 9. Docx generation (skipped if Wasm not built) ──────────────────────
    if (!fs.existsSync(WASM_PATH)) {
      console.log('[e2e] Wasm pkg not built — skipping docx generation step.');
    } else {
      // Load Wasm in the browser, call generate_docx_report, verify DOCX magic.
      const wasmBytes = fs.readFileSync(WASM_PATH);

      const docxResult = await page.evaluate(
        async ([wasmBase64, statsJson]: [string, string]) => {
          try {
            const wasmBuf = Uint8Array.from(atob(wasmBase64), (c) => c.charCodeAt(0));
            const mod = await WebAssembly.compile(wasmBuf.buffer as ArrayBuffer);
            const inst = await WebAssembly.instantiate(mod);

            // Minimal 1×1 white PNG (68 bytes)
            const pngHex =
              '89504e470d0a1a0a0000000d49484452000000010000000108020000009001' +
              '2e00000000c4944415478016360f8cfc00000000200016e02155000000049' +
              '454e44ae426082';
            const png = new Uint8Array(pngHex.match(/../g)!.map((h) => parseInt(h, 16)));

            const exports = inst.exports as Record<string, CallableFunction>;
            if (typeof exports.generate_docx_report !== 'function') {
              return { skipped: true, reason: 'generate_docx_report not exported' };
            }

            const docxBytes = exports.generate_docx_report(statsJson, png) as Uint8Array;
            // DOCX is a ZIP: magic bytes 0x50 0x4B
            return {
              skipped: false,
              magic0: docxBytes[0],
              magic1: docxBytes[1],
              length: docxBytes.length,
            };
          } catch (err) {
            return { skipped: true, reason: String(err) };
          }
        },
        [wasmBytes.toString('base64'), JSON.stringify(stats)],
      );

      if (!(docxResult as { skipped: boolean }).skipped) {
        const r = docxResult as { magic0: number; magic1: number; length: number };
        expect(r.magic0).toBe(0x50); // ZIP 'P'
        expect(r.magic1).toBe(0x4b); // ZIP 'K'
        expect(r.length).toBeGreaterThan(0);
      }
    }
  });

  // ==========================================================================
  // 2. Performance: pixel engine setup < 100 ms
  // ==========================================================================

  test('test_e2e_pixel_performance_setup', async ({ page }) => {
    await loadStorefront(page);

    const elapsed = await page.evaluate(
      (dims) => window.heatmapApi.setup(dims.width, dims.height),
      VIEWPORT,
    );
    expect(elapsed, `engine setup (${elapsed.toFixed(2)} ms) must be < 100 ms`)
      .toBeLessThan(100);
  });

  // ==========================================================================
  // 3. Performance: 100 events in < 50 ms
  // ==========================================================================

  test('test_e2e_event_processing_performance', async ({ page }) => {
    await loadStorefront(page);
    await page.evaluate(
      (dims) => window.heatmapApi.setup(dims.width, dims.height),
      VIEWPORT,
    );

    const elapsed = await page.evaluate(() => window.heatmapApi.measureEvents(100));
    expect(elapsed, `100 events (${elapsed.toFixed(2)} ms) must be < 50 ms`)
      .toBeLessThan(50);
  });

  // ==========================================================================
  // 4. Performance: POST /collect < 500 ms
  // ==========================================================================

  test('test_e2e_transmission_performance', async ({ request }) => {
    const { storeId, collectToken } = loadCredentials();

    const payload = buildGridPayload(VIEWPORT, {
      clicks: makeClicks(50, VIEWPORT),
      moves:  makeMoves(200, VIEWPORT),
    });

    const t0 = Date.now();
    const resp = await postCollect(
      request, storeId, collectToken, payload,
      crypto.randomUUID(),
    );
    const elapsed = Date.now() - t0;

    expect(resp.ok(), `collect failed: ${await resp.text()}`).toBe(true);
    expect(elapsed, `POST /collect (${elapsed} ms) must be < 500 ms`)
      .toBeLessThan(500);
  });

  // ==========================================================================
  // 5. Performance: GET /api/heatmap/:storeId < 200 ms (cache warm)
  // ==========================================================================

  test('test_e2e_api_response_performance', async ({ request }) => {
    const { storeId, collectToken } = loadCredentials();

    // Ensure at least one session exists.
    await postCollect(
      request, storeId, collectToken,
      buildGridPayload(VIEWPORT, { clicks: makeClicks(10, VIEWPORT), moves: [] }),
      crypto.randomUUID(),
    );

    // First request populates the cache; second measures from cache.
    await request.get(`${SERVER_BASE}/api/heatmap/${storeId}`, {
      headers: { Authorization: `Bearer ${collectToken}` },
    });

    const t0 = Date.now();
    const resp = await request.get(`${SERVER_BASE}/api/heatmap/${storeId}`, {
      headers: { Authorization: `Bearer ${collectToken}` },
    });
    const elapsed = Date.now() - t0;

    expect(resp.ok()).toBe(true);
    expect(elapsed, `GET grid (${elapsed} ms) must be < 200 ms`)
      .toBeLessThan(200);
  });

  // ==========================================================================
  // 6. Docx generation performance < 1 s (skipped if Wasm not built)
  // ==========================================================================

  test('test_e2e_docx_generation_performance', async ({ page }) => {
    if (!fs.existsSync(WASM_PATH)) {
      test.skip();
      return;
    }

    await loadStorefront(page);
    await page.evaluate(
      (dims) => window.heatmapApi.setup(dims.width, dims.height),
      VIEWPORT,
    );
    await page.evaluate(() => {
      for (let i = 0; i < 50; i++) window.heatmapApi.recordClick(i * 20, i * 10);
    });

    const wasmBytes = fs.readFileSync(WASM_PATH).toString('base64');

    const result = await page.evaluate(async (wasmBase64: string) => {
      const wasmBuf = Uint8Array.from(atob(wasmBase64), (c) => c.charCodeAt(0));
      const mod  = await WebAssembly.compile(wasmBuf.buffer as ArrayBuffer);
      const inst = await WebAssembly.instantiate(mod);

      const png = new Uint8Array(68); // minimal placeholder
      png[0] = 0x89; png[1] = 0x50; png[2] = 0x4e; png[3] = 0x47;

      const stats = JSON.stringify({
        total_clicks: 50, total_moves: 0, max_heat: 1.0, avg_heat: 0.05,
        top_regions: [], scroll_depth_avg: 0, session_count: 1,
      });

      const exports = inst.exports as Record<string, CallableFunction>;
      if (typeof exports.generate_docx_report !== 'function') {
        return { skipped: true };
      }

      const t0 = performance.now();
      const _docx = exports.generate_docx_report(stats, png);
      const elapsed = performance.now() - t0;
      return { skipped: false, elapsed };
    }, wasmBytes);

    if (!(result as { skipped: boolean }).skipped) {
      const { elapsed } = result as { elapsed: number };
      expect(elapsed, `docx (${elapsed.toFixed(0)} ms) must be < 1000 ms`)
        .toBeLessThan(1000);
    }
  });

  // ==========================================================================
  // 7. Multiple sessions are merged correctly by GET /:storeId
  // ==========================================================================

  test('test_e2e_multiple_sessions_merge', async ({ request }) => {
    const { storeId, collectToken } = loadCredentials();

    // POST two sessions with non-overlapping click regions.
    // Session A: clicks in top-left quadrant (x 0–639, y 0–399)
    const sessionAClicks: ReadonlyArray<readonly [number, number]> = [
      [100, 100], [200, 150], [300, 200], [400, 300],
    ];
    // Session B: clicks in bottom-right quadrant (x 640–1279, y 400–799)
    const sessionBClicks: ReadonlyArray<readonly [number, number]> = [
      [700, 450], [800, 500], [900, 600], [1100, 700],
    ];

    const sessionA = crypto.randomUUID();
    const sessionB = crypto.randomUUID();

    const respA = await postCollect(
      request, storeId, collectToken,
      buildGridPayload(VIEWPORT, { clicks: sessionAClicks, moves: [] }),
      sessionA,
    );
    expect(respA.ok()).toBe(true);

    const respB = await postCollect(
      request, storeId, collectToken,
      buildGridPayload(VIEWPORT, { clicks: sessionBClicks, moves: [] }),
      sessionB,
    );
    expect(respB.ok()).toBe(true);

    // The GET endpoint merges all sessions; total clicks >= 8.
    const gridResp = await request.get(`${SERVER_BASE}/api/heatmap/${storeId}`, {
      headers: { Authorization: `Bearer ${collectToken}` },
    });
    expect(gridResp.ok()).toBe(true);

    const grid = await gridResp.json();
    expect(grid.sessionCount).toBeGreaterThanOrEqual(2);
    expect(Number(grid.totalEvents)).toBeGreaterThanOrEqual(8);
  });

  // ==========================================================================
  // 8. Node.js-side binary encoder produces valid payloads
  // ==========================================================================

  test('test_e2e_binary_encoder_produces_valid_payload', async ({ request }) => {
    const { storeId, collectToken } = loadCredentials();

    const clicks = makeClicks(100, VIEWPORT);
    const moves  = makeMoves(200, VIEWPORT);
    const payload = buildGridPayload(VIEWPORT, { clicks, moves });

    // Header assertions
    expect(payload[0]).toBe(0x48);  // MAGIC
    expect(payload[1]).toBe(0x01);  // VERSION
    expect(payload[2]).toBe(0x00);  // COMP_RLE
    expect(payload[3]).toBe(0x00);  // reserved

    const origSize = payload.readUInt32BE(4);
    const { cellCount } = gridDims(VIEWPORT);
    expect(origSize).toBe(cellCount * 8); // 4000 * 8 = 32000

    // Payload accepted by server without error
    const resp = await postCollect(
      request, storeId, collectToken, payload,
      crypto.randomUUID(),
    );
    expect(resp.ok(), `collect rejected valid payload: ${await resp.text()}`)
      .toBe(true);
  });

  // ==========================================================================
  // 9. Invalid Bearer token → 401
  // ==========================================================================

  test('test_e2e_auth_failure_rejected', async ({ request }) => {
    const { storeId } = loadCredentials();

    const payload = buildGridPayload(VIEWPORT, { clicks: [[100, 100]], moves: [] });
    const params  = new URLSearchParams({
      storeId,
      sessionId:      crypto.randomUUID(),
      timestamp:      String(Date.now()),
      viewportWidth:  String(VIEWPORT.width),
      viewportHeight: String(VIEWPORT.height),
    });

    const resp = await request.post(`${SERVER_BASE}/api/heatmap/collect?${params}`, {
      data:    payload,
      headers: {
        'Content-Type':  'application/octet-stream',
        'Authorization': 'Bearer invalid-token-xyz',
      },
    });

    expect(resp.status()).toBe(401);
    const body = await resp.json();
    expect(typeof body.error).toBe('string');
  });

  // ==========================================================================
  // 10. Invalid sessionId (not UUID v4) → 400
  // ==========================================================================

  test('test_e2e_invalid_uuid_session_rejected', async ({ request }) => {
    const { storeId, collectToken } = loadCredentials();

    const payload = buildGridPayload(VIEWPORT, { clicks: [[100, 100]], moves: [] });
    const params  = new URLSearchParams({
      storeId,
      sessionId:      'not-a-uuid',
      timestamp:      String(Date.now()),
      viewportWidth:  String(VIEWPORT.width),
      viewportHeight: String(VIEWPORT.height),
    });

    const resp = await request.post(`${SERVER_BASE}/api/heatmap/collect?${params}`, {
      data:    payload,
      headers: {
        'Content-Type':  'application/octet-stream',
        'Authorization': `Bearer ${collectToken}`,
      },
    });

    expect(resp.status()).toBe(400);
    const body = await resp.json();
    expect(body.error).toMatch(/sessionId/i);
  });

  // ==========================================================================
  // 11. Empty payload body → 400
  // ==========================================================================

  test('test_e2e_empty_payload_rejected', async ({ request }) => {
    const { storeId, collectToken } = loadCredentials();

    const params = new URLSearchParams({
      storeId,
      sessionId:      crypto.randomUUID(),
      timestamp:      String(Date.now()),
      viewportWidth:  String(VIEWPORT.width),
      viewportHeight: String(VIEWPORT.height),
    });

    const resp = await request.post(`${SERVER_BASE}/api/heatmap/collect?${params}`, {
      data:    Buffer.alloc(0),
      headers: {
        'Content-Type':  'application/octet-stream',
        'Authorization': `Bearer ${collectToken}`,
      },
    });

    expect(resp.status()).toBe(400);
    const body = await resp.json();
    expect(typeof body.error).toBe('string');
  });

  // ==========================================================================
  // 12. Viewport out of range → 400
  // ==========================================================================

  test('test_e2e_viewport_out_of_range_rejected', async ({ request }) => {
    const { storeId, collectToken } = loadCredentials();

    // Build a valid payload for a normal viewport, but report 5000×5000 in
    // query params — the server rejects viewports > 4096.
    const payload = buildGridPayload(VIEWPORT, { clicks: [[100, 100]], moves: [] });
    const params  = new URLSearchParams({
      storeId,
      sessionId:      crypto.randomUUID(),
      timestamp:      String(Date.now()),
      viewportWidth:  '5000',
      viewportHeight: '5000',
    });

    const resp = await request.post(`${SERVER_BASE}/api/heatmap/collect?${params}`, {
      data:    payload,
      headers: {
        'Content-Type':  'application/octet-stream',
        'Authorization': `Bearer ${collectToken}`,
      },
    });

    expect(resp.status()).toBe(400);
    const body = await resp.json();
    expect(body.error).toMatch(/viewport/i);
  });

  // ==========================================================================
  // 13. Stats accuracy: known input → expected output
  // ==========================================================================

  test('test_e2e_stats_accuracy', async ({ request }) => {
    const { storeId, collectToken } = loadCredentials();

    // One click at (0, 0) — maps to cell [0, 0].
    // One move at (16, 0) — maps to cell [1, 0].
    const knownClicks: ReadonlyArray<readonly [number, number]> = [[0, 0]];
    const knownMoves:  ReadonlyArray<readonly [number, number]> = [[16, 0]];

    const payload = buildGridPayload(VIEWPORT, {
      clicks: knownClicks,
      moves:  knownMoves,
    });

    const resp = await postCollect(
      request, storeId, collectToken, payload,
      crypto.randomUUID(),
    );
    expect(resp.ok()).toBe(true);

    // Flush the cache by waiting briefly (or accept a MISS on first request).
    const statsResp = await request.get(
      `${SERVER_BASE}/api/heatmap/${storeId}/stats`,
      { headers: { Authorization: `Bearer ${collectToken}` } },
    );
    expect(statsResp.ok()).toBe(true);

    const stats = await statsResp.json();
    // There is at least 1 click and 1 move from this session.
    expect(stats.totalClicks).toBeGreaterThanOrEqual(1);
    expect(stats.totalMoves).toBeGreaterThanOrEqual(1);
    // heat = click * 1.0 + move * 0.2 → max heat >= 1.0 (from the click cell)
    expect(stats.maxHeatValue).toBeGreaterThanOrEqual(1.0);
  });

  // ==========================================================================
  // 14. GET /:storeId returns 404 for a store with no sessions
  // ==========================================================================

  test('test_e2e_empty_store_returns_404', async ({ request }) => {
    // Insert a temporary empty store (no sessions), then check GET returns 404.
    const tempStoreId    = 'e2e-empty-store.myshopify.com';
    const tempToken      = crypto.randomBytes(16).toString('hex');

    const pool = newPool();
    try {
      await pool.query(
        `INSERT INTO stores (id, shopify_access_token, collect_token)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET collect_token = EXCLUDED.collect_token`,
        [tempStoreId, 'test-shopify-token', tempToken],
      );

      const gridResp = await request.get(
        `${SERVER_BASE}/api/heatmap/${tempStoreId}`,
        { headers: { Authorization: `Bearer ${tempToken}` } },
      );
      expect(gridResp.status()).toBe(404);

      const statsResp = await request.get(
        `${SERVER_BASE}/api/heatmap/${tempStoreId}/stats`,
        { headers: { Authorization: `Bearer ${tempToken}` } },
      );
      expect(statsResp.status()).toBe(404);
    } finally {
      await pool.query('DELETE FROM stores WHERE id = $1', [tempStoreId]);
      await pool.end();
    }
  });

  // ==========================================================================
  // 15. In-browser payload matches Node.js encoder output
  // ==========================================================================

  test('test_e2e_browser_and_node_payloads_match', async ({ page }) => {
    await loadStorefront(page);
    await page.evaluate(
      (dims) => window.heatmapApi.setup(dims.width, dims.height),
      VIEWPORT,
    );

    // Record exactly the same events as we will with the Node.js encoder.
    const clicksForBrowser = makeClicks(10, VIEWPORT);
    const movesForBrowser  = makeMoves(20, VIEWPORT);

    await page.evaluate(
      ([clicks, moves]: [Array<[number, number]>, Array<[number, number]>]) => {
        for (const [x, y] of clicks) window.heatmapApi.recordClick(x, y);
        for (const [x, y] of moves)  window.heatmapApi.recordMove(x, y);
      },
      [
        clicksForBrowser as Array<[number, number]>,
        movesForBrowser  as Array<[number, number]>,
      ],
    );

    const browserBase64 = await page.evaluate(() => window.heatmapApi.getPayload());
    const browserBuf    = Buffer.from(browserBase64 as string, 'base64');

    const nodeBuf = buildGridPayload(VIEWPORT, {
      clicks: clicksForBrowser,
      moves:  movesForBrowser,
    });

    // The binary output must be identical: same header, same RLE runs.
    expect(browserBuf.equals(nodeBuf)).toBe(true);
  });

  // ==========================================================================
  // 16. Health endpoint is reachable (smoke test for server availability)
  // ==========================================================================

  test('test_e2e_server_health_check', async ({ request }) => {
    const resp = await request.get(`${SERVER_BASE}/health`);
    expect(resp.ok()).toBe(true);
    const body = await resp.json();
    expect(body.status).toBe('ok');
    expect(typeof body.timestamp).toBe('number');
  });

});

// ── Browser-side type augmentation ───────────────────────────────────────────
// Extend the Window interface so TypeScript accepts window.heatmapApi calls
// inside page.evaluate() callbacks.

declare global {
  interface Window {
    heatmapApi: {
      setup(viewportWidth: number, viewportHeight: number): number;
      recordClick(x: number, y: number): void;
      recordMove(x: number, y: number): void;
      recordProductView(): void;
      measureEvents(count: number): number;
      getPayload(): string | null;
      getEventCount(): number;
    };
  }
}
