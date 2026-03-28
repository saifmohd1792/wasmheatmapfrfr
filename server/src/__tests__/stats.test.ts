/**
 * Tests for the statistics aggregation endpoint and its supporting functions.
 *
 * Pure-function tests (estimateElement, estimateScrollDepth, computeFullStats)
 * require no mocks.  Integration tests for GET /:storeId/stats mock the DB
 * and cache layers.
 *
 * Invariants verified:
 *   - averageHeat <= maxHeatValue
 *   - scrollDepthAvg in [0, 100]
 *   - topRegions sorted descending by heatValue, length <= 10
 *   - all numeric fields >= 0
 */

import request from 'supertest';
import { app } from '../index';

import { mockQueryFn }                                           from './__mocks__/db';
import { mockGetGrid, mockGetStats, mockSetStats, mockInvalidateStats } from './__mocks__/cache';

import { buildRlePayload, buildZeroPayload, CellData }           from './helpers/payload';
import {
  estimateElement,
  estimateScrollDepth,
  computeFullStats,
  zeroStats,
  StatsResponse,
}                                                                from '../stats';
import { CELL_SIZE }                                             from '../grid';

// ── Shared helpers ────────────────────────────────────────────────────────────

const COLLECT_TOKEN = 'test-collect-token-abc123';
const STORE_ID      = 'myshop.myshopify.com';

function getStats(storeId = STORE_ID) {
  return request(app)
    .get(`/api/heatmap/${storeId}/stats`)
    .set('Authorization', `Bearer ${COLLECT_TOKEN}`);
}

function mockAuthOk() {
  mockQueryFn.mockResolvedValueOnce({ rows: [{ id: STORE_ID }], rowCount: 1 });
}

function mockNoSessions() {
  mockQueryFn.mockResolvedValueOnce({ rows: [], rowCount: 0 });
}

function mockSessions(cells: CellData[], gridW: number, gridH: number) {
  const payload = buildRlePayload(cells);
  const total   = cells.reduce((s, c) => s + c.clicks + c.moves, 0);
  mockQueryFn.mockResolvedValueOnce({
    rows: [{
      grid_data:   payload,
      grid_width:  gridW,
      grid_height: gridH,
      received_at: new Date('2025-01-15T12:00:00.000Z'),
    }],
    rowCount: 1,
  });
  return total;
}

/** Build a flat LE buffer from raw click/move pairs for unit tests. */
function buildLeBuffer(pairs: Array<[number, number]>): Buffer {
  const buf = Buffer.allocUnsafe(pairs.length * 8);
  pairs.forEach(([clicks, moves], i) => {
    buf.writeUInt32LE(clicks, i * 8);
    buf.writeUInt32LE(moves,  i * 8 + 4);
  });
  return buf;
}

// ============================================================================
// Unit tests — estimateElement
// ============================================================================

describe('estimateElement', () => {
  // Grid: 10 wide, 10 tall — easy to reason about fractions.
  const W = 10, H = 10;

  test('top row (row=0) → Hero/Header', () => {
    expect(estimateElement(5, 0, W, H)).toBe('Hero/Header');
  });

  test('row 1 of 10 (10%) → Hero/Header', () => {
    expect(estimateElement(5, 1, W, H)).toBe('Hero/Header');
  });

  test('row 2 of 10 (20%) → Product Cards', () => {
    // rowFrac = 2/10 = 0.20, boundary belongs to Product Cards
    expect(estimateElement(5, 2, W, H)).toBe('Product Cards');
  });

  test('row 3 of 10 (30%) → Product Cards', () => {
    expect(estimateElement(5, 3, W, H)).toBe('Product Cards');
  });

  test('row 7 of 10 (70%) → Footer/CTA', () => {
    // rowFrac = 7/10 = 0.70, boundary belongs to Footer/CTA
    expect(estimateElement(5, 7, W, H)).toBe('Footer/CTA');
  });

  test('row 9 of 10 (90%) → Footer/CTA', () => {
    expect(estimateElement(5, 9, W, H)).toBe('Footer/CTA');
  });

  // Middle zone (rows 4-6): horizontal refinement applies.
  test('middle + far-right col → Sidebar', () => {
    // col=9/10 = 90% → Sidebar
    expect(estimateElement(9, 5, W, H)).toBe('Sidebar');
  });

  test('middle + center col → Main Content', () => {
    // col=5/10 = 50% → Main Content
    expect(estimateElement(5, 5, W, H)).toBe('Main Content');
  });

  test('middle + left col → Navigation', () => {
    // col=1/10 = 10% → Navigation
    expect(estimateElement(1, 5, W, H)).toBe('Navigation');
  });

  test('zero-size grid → Unknown', () => {
    expect(estimateElement(0, 0, 0, 0)).toBe('Unknown');
    expect(estimateElement(0, 0, 5, 0)).toBe('Unknown');
  });
});

// ============================================================================
// Unit tests — estimateScrollDepth
// ============================================================================

describe('estimateScrollDepth', () => {
  test('empty buffer → 0', () => {
    expect(estimateScrollDepth(Buffer.alloc(0), 0, 0)).toBe(0);
  });

  test('all-zero cells → 0', () => {
    const buf = buildLeBuffer([[0, 0], [0, 0], [0, 0], [0, 0]]);
    expect(estimateScrollDepth(buf, 2, 2)).toBe(0);
  });

  test('activity only in top row → shallow depth', () => {
    // Grid 2 wide x 4 tall. Only row 0 active.
    const buf = buildLeBuffer([
      [5, 2], [1, 0],   // row 0 (active)
      [0, 0], [0, 0],   // row 1
      [0, 0], [0, 0],   // row 2
      [0, 0], [0, 0],   // row 3
    ]);
    // deepest active row = 0 → depth = (0+1)/4 * 100 = 25%
    expect(estimateScrollDepth(buf, 2, 4)).toBe(25);
  });

  test('activity in bottom row → 100%', () => {
    // Grid 1x4. Only last row active.
    const buf = buildLeBuffer([[0, 0], [0, 0], [0, 0], [3, 1]]);
    expect(estimateScrollDepth(buf, 1, 4)).toBe(100);
  });

  test('activity at 50% depth (row 1 of 4)', () => {
    // Grid 1x4. Active at row 1.
    const buf = buildLeBuffer([[0, 0], [0, 1], [0, 0], [0, 0]]);
    // depth = (1+1)/4 * 100 = 50%
    expect(estimateScrollDepth(buf, 1, 4)).toBe(50);
  });

  test('move-only activity counts toward depth', () => {
    const buf = buildLeBuffer([[0, 0], [0, 5]]); // row 1, moves only
    expect(estimateScrollDepth(buf, 1, 2)).toBe(100);
  });
});

// ============================================================================
// Unit tests — computeFullStats
// ============================================================================

describe('computeFullStats', () => {
  test('zero-dimension grid → all-zero stats', () => {
    const stats = computeFullStats(Buffer.alloc(0), 0, 0, 0);
    expect(stats.totalClicks).toBe(0);
    expect(stats.totalMoves).toBe(0);
    expect(stats.maxHeatValue).toBe(0);
    expect(stats.averageHeat).toBe(0);
    expect(stats.topRegions).toHaveLength(0);
    expect(stats.scrollDepthAvg).toBe(0);
    expect(stats.sessionCount).toBe(0);
  });

  test('all-zero cell values → all-zero stats', () => {
    const buf   = buildLeBuffer([[0, 0], [0, 0]]);
    const stats = computeFullStats(buf, 2, 1, 1);
    expect(stats.totalClicks).toBe(0);
    expect(stats.maxHeatValue).toBe(0);
    expect(stats.topRegions).toHaveLength(0);
  });

  test('single hot cell → topRegions of length 1', () => {
    const buf   = buildLeBuffer([[10, 5]]);  // heat = 10 + 5*0.2 = 11
    const stats = computeFullStats(buf, 1, 1, 1);
    expect(stats.totalClicks).toBe(10);
    expect(stats.totalMoves).toBe(5);
    expect(stats.maxHeatValue).toBe(11);
    expect(stats.topRegions).toHaveLength(1);
    expect(stats.topRegions[0].gridRow).toBe(0);
    expect(stats.topRegions[0].gridCol).toBe(0);
    expect(stats.topRegions[0].heatValue).toBe(11);
    expect(stats.topRegions[0].clickCount).toBe(10);
  });

  test('invariant: averageHeat <= maxHeatValue', () => {
    const pairs: Array<[number, number]> = Array.from({ length: 20 }, (_, i) => [i, i * 2]);
    const buf   = buildLeBuffer(pairs);
    const stats = computeFullStats(buf, 4, 5, 3);
    expect(stats.averageHeat).toBeLessThanOrEqual(stats.maxHeatValue);
  });

  test('invariant: topRegions sorted descending by heatValue', () => {
    // Create 15 cells with varying heat values (more than top-10 cap).
    const pairs: Array<[number, number]> = Array.from({ length: 15 }, (_, i) => [i, 0]);
    const buf   = buildLeBuffer(pairs);
    const stats = computeFullStats(buf, 5, 3, 1);

    expect(stats.topRegions.length).toBeLessThanOrEqual(10);
    for (let i = 1; i < stats.topRegions.length; i++) {
      expect(stats.topRegions[i - 1].heatValue)
        .toBeGreaterThanOrEqual(stats.topRegions[i].heatValue);
    }
  });

  test('caps topRegions at 10 even with many active cells', () => {
    const pairs: Array<[number, number]> = Array.from({ length: 50 }, (_, i) => [i + 1, 1]);
    const buf   = buildLeBuffer(pairs);
    const stats = computeFullStats(buf, 10, 5, 1);
    expect(stats.topRegions).toHaveLength(10);
  });

  test('estimatedElement is populated for each top region', () => {
    const pairs: Array<[number, number]> = Array.from({ length: 4 }, (_, i) => [i + 1, 0]);
    const buf   = buildLeBuffer(pairs);
    const stats = computeFullStats(buf, 2, 2, 1);
    for (const region of stats.topRegions) {
      expect(typeof region.estimatedElement).toBe('string');
      expect(region.estimatedElement.length).toBeGreaterThan(0);
    }
  });

  test('scrollDepthAvg is between 0 and 100', () => {
    const pairs: Array<[number, number]> = [[5, 3], [0, 0], [2, 1], [0, 0]];
    const buf   = buildLeBuffer(pairs);
    const stats = computeFullStats(buf, 2, 2, 2);
    expect(stats.scrollDepthAvg).toBeGreaterThanOrEqual(0);
    expect(stats.scrollDepthAvg).toBeLessThanOrEqual(100);
  });

  test('clustered distribution: hottest cell dominates topRegions', () => {
    // Cell at index 3 is much hotter than others.
    const pairs: Array<[number, number]> = [[1, 0], [1, 0], [1, 0], [100, 50], [1, 0]];
    const buf   = buildLeBuffer(pairs);
    const stats = computeFullStats(buf, 5, 1, 1);
    expect(stats.topRegions[0].gridCol).toBe(3);
    expect(stats.topRegions[0].heatValue).toBe(110); // 100 + 50*0.2
  });

  test('uniform distribution: all cells have equal heat', () => {
    const pairs: Array<[number, number]> = Array.from({ length: 9 }, () => [2, 0]);
    const buf   = buildLeBuffer(pairs);
    const stats = computeFullStats(buf, 3, 3, 1);
    expect(stats.totalClicks).toBe(18);
    expect(stats.maxHeatValue).toBe(2);
    // Average = maxHeat when all cells are equal.
    expect(stats.averageHeat).toBe(stats.maxHeatValue);
  });

  test('sparse distribution: mostly zeros, a few hot spots', () => {
    // 10 cells, only 2 are hot.
    const pairs: Array<[number, number]> = [
      [0, 0], [0, 0], [0, 0], [0, 0], [0, 0],
      [8, 4], [0, 0], [0, 0], [3, 1], [0, 0],
    ];
    const buf   = buildLeBuffer(pairs);
    const stats = computeFullStats(buf, 5, 2, 1);
    expect(stats.topRegions).toHaveLength(2);
    // averageHeat is over ALL cells, so much lower than max.
    expect(stats.averageHeat).toBeLessThan(stats.maxHeatValue);
    expect(stats.totalClicks).toBe(11);
  });

  test('timestampGenerated is a valid ISO 8601 string', () => {
    const buf   = buildLeBuffer([[1, 0]]);
    const stats = computeFullStats(buf, 1, 1, 1);
    expect(() => new Date(stats.timestampGenerated)).not.toThrow();
    expect(new Date(stats.timestampGenerated).getTime()).toBeGreaterThan(0);
  });

  test('zeroStats() exports correct empty structure', () => {
    const s = zeroStats(5);
    expect(s.totalClicks).toBe(0);
    expect(s.sessionCount).toBe(5);
    expect(s.topRegions).toHaveLength(0);
  });
});

// ============================================================================
// Integration tests — GET /api/heatmap/:storeId/stats
// ============================================================================

describe('GET /api/heatmap/:storeId/stats — happy path', () => {
  test('returns 200 with correct stats shape on cache miss', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockAuthOk();

    const cells: CellData[] = [
      { clicks: 10, moves: 5 },
      { clicks:  3, moves: 0 },
    ];
    mockSessions(cells, 2, 1);

    const res = await getStats();

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('MISS');

    const body = res.body as StatsResponse;
    expect(typeof body.totalClicks).toBe('number');
    expect(typeof body.totalMoves).toBe('number');
    expect(typeof body.maxHeatValue).toBe('number');
    expect(typeof body.averageHeat).toBe('number');
    expect(Array.isArray(body.topRegions)).toBe(true);
    expect(typeof body.scrollDepthAvg).toBe('number');
    expect(typeof body.sessionCount).toBe('number');
    expect(typeof body.timestampGenerated).toBe('string');
  });

  test('totals match source data', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockAuthOk();

    const cells: CellData[] = [
      { clicks: 7, moves: 3 },
      { clicks: 2, moves: 1 },
    ];
    mockSessions(cells, 2, 1);

    const res = await getStats();
    expect(res.status).toBe(200);
    expect(res.body.totalClicks).toBe(9);
    expect(res.body.totalMoves).toBe(4);
  });

  test('topRegions sorted descending by heatValue', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockAuthOk();

    // 4 cells in a 2x2 grid with distinct heats.
    const cells: CellData[] = [
      { clicks: 1, moves: 0 },  // heat 1
      { clicks: 5, moves: 0 },  // heat 5
      { clicks: 3, moves: 0 },  // heat 3
      { clicks: 8, moves: 0 },  // heat 8
    ];
    mockSessions(cells, 2, 2);

    const res = await getStats();
    expect(res.status).toBe(200);
    const regions = res.body.topRegions;
    expect(regions).toHaveLength(4);
    for (let i = 1; i < regions.length; i++) {
      expect(regions[i - 1].heatValue).toBeGreaterThanOrEqual(regions[i].heatValue);
    }
    // Hottest cell (index 3, clicks=8) should be first.
    expect(regions[0].heatValue).toBe(8);
  });

  test('estimatedElement is a non-empty string for each region', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockAuthOk();

    // 10x10 grid to test varied zone classification.
    const cells: CellData[] = Array.from({ length: 100 }, (_, i) => ({
      clicks: (i % 5) + 1,
      moves:  i % 3,
    }));
    mockSessions(cells, 10, 10);

    const res = await getStats();
    expect(res.status).toBe(200);
    for (const r of res.body.topRegions) {
      expect(typeof r.estimatedElement).toBe('string');
      expect(r.estimatedElement.length).toBeGreaterThan(0);
      expect(r.estimatedElement).not.toBe('Unknown');
    }
  });

  test('invariant: averageHeat <= maxHeatValue', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockAuthOk();

    const cells: CellData[] = Array.from({ length: 6 }, (_, i) => ({
      clicks: i * 2,
      moves:  i,
    }));
    mockSessions(cells, 3, 2);

    const res = await getStats();
    expect(res.body.averageHeat).toBeLessThanOrEqual(res.body.maxHeatValue);
  });

  test('invariant: scrollDepthAvg in [0, 100]', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockAuthOk();

    const cells: CellData[] = [{ clicks: 1, moves: 0 }];
    mockSessions(cells, 1, 1);

    const res = await getStats();
    expect(res.body.scrollDepthAvg).toBeGreaterThanOrEqual(0);
    expect(res.body.scrollDepthAvg).toBeLessThanOrEqual(100);
  });

  test('stores stats in cache after DB query', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockAuthOk();
    mockSessions([{ clicks: 3, moves: 1 }], 1, 1);

    await getStats();

    expect(mockSetStats).toHaveBeenCalledWith(STORE_ID, expect.any(String));
    const stored = mockSetStats.mock.calls[0][1];
    const parsed = JSON.parse(stored) as StatsResponse;
    expect(parsed.totalClicks).toBe(3);
  });
});

// ============================================================================
// Cache behaviour
// ============================================================================

describe('GET /api/heatmap/:storeId/stats — cache', () => {
  test('returns cached stats on HIT without querying sessions table', async () => {
    const cachedStats: StatsResponse = {
      totalClicks: 50, totalMoves: 20, maxHeatValue: 10, averageHeat: 2,
      topRegions: [], scrollDepthAvg: 75, sessionCount: 5,
      timestampGenerated: '2025-01-15T12:00:00.000Z',
    };
    mockGetStats.mockResolvedValueOnce(JSON.stringify(cachedStats));
    // Auth still runs.
    mockAuthOk();

    const res = await getStats();

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('HIT');
    // Only 1 DB call (auth SELECT), no sessions query.
    expect(mockQueryFn).toHaveBeenCalledTimes(1);
    expect(res.body.totalClicks).toBe(50);
    expect(res.body.sessionCount).toBe(5);
  });

  test('grid cache miss does not affect stats cache (independent keys)', async () => {
    mockGetStats.mockResolvedValueOnce(null);    // stats cache miss
    mockGetGrid.mockResolvedValueOnce('cached'); // grid cache irrelevant here
    mockAuthOk();
    mockSessions([{ clicks: 1, moves: 0 }], 1, 1);

    const res = await getStats();
    expect(res.status).toBe(200);
    // Stats were computed from DB, not from grid cache.
    expect(mockSetStats).toHaveBeenCalledTimes(1);
  });

  test('collect invalidates stats cache alongside grid cache', async () => {
    // Setup: auth + insert succeed.
    mockQueryFn.mockResolvedValueOnce({ rows: [{ id: STORE_ID }], rowCount: 1 });
    mockQueryFn.mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
    const payload    = buildZeroPayload(16, 16);

    await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({
        storeId: STORE_ID, sessionId: SESSION_ID,
        timestamp: String(Date.now()), viewportWidth: '16', viewportHeight: '16',
      })
      .send(payload);

    expect(mockInvalidateStats).toHaveBeenCalledWith(STORE_ID);
  });

  test('stats cache miss serves correctly even when setCachedStats rejects', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockSetStats.mockRejectedValueOnce(new Error('Redis write failure'));
    mockAuthOk();
    mockSessions([{ clicks: 1, moves: 0 }], 1, 1);

    const res = await getStats();
    // Response still succeeds even though cache write failed.
    expect(res.status).toBe(200);
    expect(res.body.totalClicks).toBe(1);
  });
});

// ============================================================================
// No data (404)
// ============================================================================

describe('GET /api/heatmap/:storeId/stats — no data', () => {
  test('returns 404 with zero-value stats when store has no sessions', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockAuthOk();
    mockNoSessions();

    const res = await getStats();

    expect(res.status).toBe(404);
    const body = res.body as StatsResponse;
    expect(body.totalClicks).toBe(0);
    expect(body.totalMoves).toBe(0);
    expect(body.maxHeatValue).toBe(0);
    expect(body.averageHeat).toBe(0);
    expect(body.topRegions).toHaveLength(0);
    expect(body.scrollDepthAvg).toBe(0);
    expect(body.sessionCount).toBe(0);
  });
});

// ============================================================================
// Auth failures
// ============================================================================

describe('GET /api/heatmap/:storeId/stats — auth', () => {
  test('returns 401 when Authorization header is absent', async () => {
    const res = await request(app).get(`/api/heatmap/${STORE_ID}/stats`);
    expect(res.status).toBe(401);
  });

  test('returns 401 for wrong token', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockQueryFn.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const res = await request(app)
      .get(`/api/heatmap/${STORE_ID}/stats`)
      .set('Authorization', 'Bearer wrong');
    expect(res.status).toBe(401);
  });
});

// ============================================================================
// storeId format validation (400)
// ============================================================================

describe('GET /api/heatmap/:storeId/stats — storeId validation', () => {
  test('returns 400 for storeId starting with a dot', async () => {
    const res = await getStats('.bad-id');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/storeId/i);
  });

  test('accepts a valid Shopify domain as storeId', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockQueryFn.mockResolvedValueOnce({ rows: [{ id: 'my-store.myshopify.com' }], rowCount: 1 });
    mockSessions([{ clicks: 1, moves: 0 }], 1, 1);

    const res = await request(app)
      .get('/api/heatmap/my-store.myshopify.com/stats')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`);

    expect(res.status).not.toBe(400);
  });
});

// ============================================================================
// DB error handling
// ============================================================================

describe('GET /api/heatmap/:storeId/stats — DB errors', () => {
  test('returns 500 when sessions query throws', async () => {
    mockGetStats.mockResolvedValueOnce(null);
    mockAuthOk();
    mockQueryFn.mockRejectedValueOnce(new Error('connection timeout'));

    const res = await getStats();
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/reconstruct/i);
  });
});
