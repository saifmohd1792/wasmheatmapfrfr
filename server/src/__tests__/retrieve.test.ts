/**
 * Integration tests for GET /api/heatmap/:storeId
 *
 * DB and cache are replaced by manual mocks (no real Postgres or Redis).
 * Binary payloads are built with helpers/payload.ts so the decompression
 * path is exercised end-to-end.
 */

import request from 'supertest';
import { app }  from '../index';

import { mockQueryFn }                         from './__mocks__/db';
import { mockGetGrid, mockSetGrid, mockInvalidate } from './__mocks__/cache';

import {
  buildZeroPayload,
  buildRlePayload,
  CellData,
}                                              from './helpers/payload';
import { decompress }                          from '../compression';
import { CELL_SIZE }                           from '../grid';

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const COLLECT_TOKEN = 'test-collect-token-abc123';
const STORE_ID      = 'myshop.myshopify.com';

// A grid for a 1280x800 viewport:  80 cols x 50 rows = 4 000 cells
const VP_WIDTH  = 1280;
const VP_HEIGHT = 800;
const GRID_W    = Math.ceil(VP_WIDTH  / CELL_SIZE); // 80
const GRID_H    = Math.ceil(VP_HEIGHT / CELL_SIZE); // 50
const CELL_CNT  = GRID_W * GRID_H;                  // 4 000

// ---------------------------------------------------------------------------
// Helper: build a compressed BYTEA-style Buffer the DB would return
// ---------------------------------------------------------------------------

function makeSessionRow(cells?: CellData[]): {
  grid_data:   Buffer;
  grid_width:  number;
  grid_height: number;
  event_count: string;
  received_at: Date;
} {
  const c = cells ?? Array.from({ length: CELL_CNT }, () => ({ clicks: 0, moves: 0 }));
  const payload = buildRlePayload(c);
  const totalEvents = c.reduce((s, { clicks, moves }) => s + clicks + moves, 0);
  return {
    grid_data:   payload,
    grid_width:  GRID_W,
    grid_height: GRID_H,
    event_count: String(totalEvents),
    received_at: new Date('2025-01-15T12:00:00.000Z'),
  };
}

/** Resolve DB auth + data query calls in sequence. */
function mockAuthOk(): void {
  mockQueryFn.mockResolvedValueOnce({ rows: [{ id: STORE_ID }], rowCount: 1 });
}

function mockDataRows(rows: ReturnType<typeof makeSessionRow>[]): void {
  mockQueryFn.mockResolvedValueOnce({ rows, rowCount: rows.length });
}

/** Build an authorised GET request. */
const getHeatmap = (storeId = STORE_ID) =>
  request(app)
    .get(`/api/heatmap/${storeId}`)
    .set('Authorization', `Bearer ${COLLECT_TOKEN}`);

// ===========================================================================
// Happy path
// ===========================================================================

describe('GET /api/heatmap/:storeId -- populated store', () => {
  test('returns 200 with correct gridData shape on cache miss', async () => {
    mockGetGrid.mockResolvedValueOnce(null); // cache miss
    mockAuthOk();

    const cells: CellData[] = Array.from({ length: CELL_CNT }, (_, i) => ({
      clicks: i % 5,
      moves:  i % 3,
    }));
    mockDataRows([makeSessionRow(cells)]);
    mockSetGrid.mockResolvedValueOnce(undefined);

    const res = await getHeatmap();

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('MISS');

    const body = res.body;
    expect(body.gridWidth).toBe(GRID_W);
    expect(body.gridHeight).toBe(GRID_H);
    expect(body.cellSize).toBe(16);
    expect(typeof body.gridData).toBe('string');
    expect(typeof body.lastUpdated).toBe('string');
    expect(body.sessionCount).toBe(1);
    expect(typeof body.totalEvents).toBe('string');
    expect(body.stats).toBeDefined();
    expect(Array.isArray(body.stats.topRegions)).toBe(true);
  });

  test('gridData decodes to correct Uint32Array with expected values', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockAuthOk();

    // One-cell grid: viewport 16x16 -> 1x1 grid.
    const singleCell: CellData[] = [{ clicks: 7, moves: 3 }];
    const payload = buildRlePayload(singleCell);

    mockQueryFn.mockResolvedValueOnce({ rows: [{ id: STORE_ID }], rowCount: 1 });
    mockQueryFn.mockResolvedValueOnce({
      rows: [{
        grid_data:   payload,
        grid_width:  1,
        grid_height: 1,
        event_count: '10',
        received_at: new Date(),
      }],
      rowCount: 1,
    });

    const res = await request(app)
      .get(`/api/heatmap/${STORE_ID}`)
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`);

    expect(res.status).toBe(200);

    // Decode gridData: should be 1 cell -> 2 u32 LE values [clicks=7, moves=3]
    const bytes = Buffer.from(res.body.gridData, 'base64');
    expect(bytes.length).toBe(8); // 1 cell * 2 * 4 bytes
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    expect(u32[0]).toBe(7); // clicks
    expect(u32[1]).toBe(3); // moves
  });

  test('merges multiple sessions by cell summation', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockAuthOk();

    // Two sessions, each with the same 1x1 grid but different click counts.
    const session1: CellData[] = [{ clicks: 5, moves: 2 }];
    const session2: CellData[] = [{ clicks: 3, moves: 1 }];

    const payload1 = buildRlePayload(session1);
    const payload2 = buildRlePayload(session2);

    mockQueryFn.mockResolvedValueOnce({ rows: [{ id: STORE_ID }], rowCount: 1 });
    mockQueryFn.mockResolvedValueOnce({
      rows: [
        { grid_data: payload1, grid_width: 1, grid_height: 1, event_count: '7',  received_at: new Date() },
        { grid_data: payload2, grid_width: 1, grid_height: 1, event_count: '4',  received_at: new Date() },
      ],
      rowCount: 2,
    });

    const res = await request(app)
      .get(`/api/heatmap/${STORE_ID}`)
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.sessionCount).toBe(2);

    // Merged: clicks = 5+3 = 8, moves = 2+1 = 3
    const bytes = Buffer.from(res.body.gridData, 'base64');
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    expect(u32[0]).toBe(8); // merged clicks
    expect(u32[1]).toBe(3); // merged moves

    // totalEvents = 8 + 3 = 11
    expect(res.body.totalEvents).toBe('11');
  });

  test('stats reflect merged grid values', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockAuthOk();

    const cells: CellData[] = [
      { clicks: 10, moves: 0 },
      { clicks:  0, moves: 5 },
    ];
    const payload = buildRlePayload(cells);

    mockQueryFn.mockResolvedValueOnce({ rows: [{ id: STORE_ID }], rowCount: 1 });
    mockQueryFn.mockResolvedValueOnce({
      rows: [{
        grid_data:   payload,
        grid_width:  2,
        grid_height: 1,
        event_count: '15',
        received_at: new Date(),
      }],
      rowCount: 1,
    });

    const res = await request(app)
      .get(`/api/heatmap/${STORE_ID}`)
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`);

    expect(res.status).toBe(200);
    const { stats } = res.body;
    expect(stats.totalClicks).toBe(10);
    expect(stats.totalMoves).toBe(5);
    // maxHeat: cell0 = 10*1 + 0*0.2 = 10.0
    expect(stats.maxHeat).toBe(10.0);
    expect(stats.topRegions).toHaveLength(2); // both cells are non-zero
    expect(stats.topRegions[0].clickCount).toBe(10); // hottest first
  });
});

// ===========================================================================
// Cache behaviour
// ===========================================================================

describe('GET /api/heatmap/:storeId -- cache', () => {
  test('returns cached response on HIT without querying the sessions table', async () => {
    const cachedBody = JSON.stringify({
      gridData:     Buffer.alloc(0).toString('base64'),
      gridWidth:    80,
      gridHeight:   50,
      cellSize:     16,
      lastUpdated:  '2025-01-15T12:00:00.000Z',
      sessionCount: 3,
      totalEvents:  '42',
      stats: { totalClicks: 30, totalMoves: 12, maxHeat: 5, avgHeat: 0.1, topRegions: [] },
    });
    mockGetGrid.mockResolvedValueOnce(cachedBody);
    // Auth middleware always runs, even on a cache hit.
    mockAuthOk();

    const res = await getHeatmap();

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('HIT');
    // Only the auth SELECT ran; the sessions SELECT did NOT.
    expect(mockQueryFn).toHaveBeenCalledTimes(1);
    expect(res.body.sessionCount).toBe(3);
    expect(res.body.totalEvents).toBe('42');
  });

  test('stores result in cache after DB query (cache miss path)', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockAuthOk();
    mockDataRows([makeSessionRow()]);

    await getHeatmap();

    expect(mockSetGrid).toHaveBeenCalledWith(
      STORE_ID,
      expect.any(String)   // the serialised JSON
    );
    // Ensure stored JSON is parseable.
    const stored = mockSetGrid.mock.calls[0][1];
    expect(() => JSON.parse(stored)).not.toThrow();
  });

  test('collect invalidates the cache for the store', async () => {
    // Use the collect endpoint to trigger invalidation.
    mockQueryFn.mockResolvedValueOnce({ rows: [{ id: STORE_ID }], rowCount: 1 }); // auth
    mockQueryFn.mockResolvedValueOnce({ rows: [], rowCount: 1 });                 // insert

    const payload = buildZeroPayload(VP_WIDTH, VP_HEIGHT);
    const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

    await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({
        storeId:        STORE_ID,
        sessionId:      SESSION_ID,
        timestamp:      String(Date.now()),
        viewportWidth:  String(VP_WIDTH),
        viewportHeight: String(VP_HEIGHT),
      })
      .send(payload);

    expect(mockInvalidate).toHaveBeenCalledWith(STORE_ID);
  });

  test('cache-miss response is served even when setCachedGrid rejects', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockSetGrid.mockRejectedValueOnce(new Error('Redis write failed'));
    mockAuthOk();
    mockDataRows([makeSessionRow()]);

    // Should still return 200 even though cache write failed.
    const res = await getHeatmap();
    expect(res.status).toBe(200);
  });
});

// ===========================================================================
// No data (404)
// ===========================================================================

describe('GET /api/heatmap/:storeId -- no data', () => {
  test('returns 404 with empty grid when store has no sessions', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockAuthOk();
    mockDataRows([]); // no sessions

    const res = await getHeatmap();

    expect(res.status).toBe(404);
    const body = res.body;
    expect(body.gridWidth).toBe(0);
    expect(body.gridHeight).toBe(0);
    expect(body.sessionCount).toBe(0);
    expect(body.totalEvents).toBe('0');
    expect(body.stats.totalClicks).toBe(0);
    expect(body.stats.topRegions).toEqual([]);
  });
});

// ===========================================================================
// Auth failures
// ===========================================================================

describe('GET /api/heatmap/:storeId -- auth', () => {
  test('returns 401 when Authorization header is missing', async () => {
    const res = await request(app).get(`/api/heatmap/${STORE_ID}`);
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/Authorization/i);
  });

  test('returns 401 for wrong collect_token', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockQueryFn.mockResolvedValueOnce({ rows: [], rowCount: 0 }); // auth fails

    const res = await request(app)
      .get(`/api/heatmap/${STORE_ID}`)
      .set('Authorization', 'Bearer wrong-token');

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/credentials/i);
  });
});

// ===========================================================================
// storeId format validation (400)
// ===========================================================================

describe('GET /api/heatmap/:storeId -- storeId validation', () => {
  test('returns 400 for a storeId that starts with a dot', async () => {
    const res = await getHeatmap('.invalid');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/storeId/i);
  });

  test('returns 400 for a storeId that is a single space', async () => {
    const res = await request(app)
      .get('/api/heatmap/ ')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`);
    // Express normalises the URL so we get a 400 from format check or 404 from routing
    expect([400, 404]).toContain(res.status);
  });

  test('accepts a valid Shopify store domain as storeId', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockAuthOk();
    mockDataRows([makeSessionRow()]);

    const res = await request(app)
      .get('/api/heatmap/my-shop.myshopify.com')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`);

    // Should pass format check (200 or 401 depending on DB mock)
    expect(res.status).not.toBe(400);
  });
});

// ===========================================================================
// gridData integrity verification
// ===========================================================================

describe('GET /api/heatmap/:storeId -- gridData integrity', () => {
  test('re-decompressing a DB row matches gridData returned in response', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockAuthOk();

    const cells: CellData[] = Array.from({ length: 4 }, (_, i) => ({
      clicks: i + 1,
      moves:  i * 2,
    }));
    const payload = buildRlePayload(cells);
    // 2x2 grid -> 2 cols, 2 rows
    mockQueryFn.mockResolvedValueOnce({ rows: [{ id: STORE_ID }], rowCount: 1 });
    mockQueryFn.mockResolvedValueOnce({
      rows: [{
        grid_data:   payload,
        grid_width:  2,
        grid_height: 2,
        event_count: String(cells.reduce((s, c) => s + c.clicks + c.moves, 0)),
        received_at: new Date(),
      }],
      rowCount: 1,
    });

    const res = await request(app)
      .get(`/api/heatmap/${STORE_ID}`)
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`);

    expect(res.status).toBe(200);

    // Decode returned gridData and verify each cell matches source cells.
    const bytes = Buffer.from(res.body.gridData, 'base64');
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);

    cells.forEach(({ clicks, moves }, i) => {
      expect(u32[i * 2]).toBe(clicks);     // clicks match
      expect(u32[i * 2 + 1]).toBe(moves);  // moves match
    });

    // totalEvents from response must equal sum of all clicks+moves.
    const expectedTotal = cells.reduce((s, c) => s + c.clicks + c.moves, 0);
    expect(res.body.totalEvents).toBe(String(expectedTotal));
  });
});

// ===========================================================================
// DB error handling
// ===========================================================================

describe('GET /api/heatmap/:storeId -- DB errors', () => {
  test('returns 500 when the sessions query throws', async () => {
    mockGetGrid.mockResolvedValueOnce(null);
    mockAuthOk();
    mockQueryFn.mockRejectedValueOnce(new Error('connection refused'));

    const res = await getHeatmap();
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/retrieve/i);
  });
});
