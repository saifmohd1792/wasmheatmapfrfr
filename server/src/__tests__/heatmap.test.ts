/**
 * Integration tests for POST /api/heatmap/collect
 *
 * The database is replaced by the manual mock in __mocks__/db.ts so no real
 * Postgres connection is needed.  Auth is exercised by pre-loading mock DB
 * responses.  All binary payloads are built with the helpers/payload module.
 */

import request from 'supertest';
import { app }  from '../index';
import { mockQueryFn } from './__mocks__/db';
import {
  buildZeroPayload,
  buildGarbagePayload,
  buildBadMagicPayload,
  buildRlePayload,
} from './helpers/payload';

// ── Shared test data ──────────────────────────────────────────────────────────

/** A known-good collect_token for the test store. */
const COLLECT_TOKEN = 'test-collect-token-abc123';
const STORE_ID      = 'myshop.myshopify.com';
const SESSION_ID    = '550e8400-e29b-41d4-a716-446655440000'; // valid v4
const TIMESTAMP     = String(Date.now());
const VP_WIDTH      = '1280';
const VP_HEIGHT     = '800';

/** Supertest base with correct binary Content-Type. */
const baseRequest = () =>
  request(app)
    .post('/api/heatmap/collect')
    .set('Content-Type', 'application/octet-stream')
    .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
    .query({
      storeId:        STORE_ID,
      sessionId:      SESSION_ID,
      timestamp:      TIMESTAMP,
      viewportWidth:  VP_WIDTH,
      viewportHeight: VP_HEIGHT,
    });

/** Make the DB mock behave as if the store exists. */
function mockStoreExists() {
  mockQueryFn.mockResolvedValueOnce({
    rows:     [{ id: STORE_ID }],
    rowCount: 1,
  });
}

/** Make the DB mock behave as if the store does NOT exist. */
function mockStoreNotFound() {
  mockQueryFn.mockResolvedValueOnce({ rows: [], rowCount: 0 });
}

/** Make the DB mock succeed for the INSERT. */
function mockInsertSuccess() {
  mockQueryFn.mockResolvedValueOnce({ rows: [], rowCount: 1 });
}

// ── Happy path ────────────────────────────────────────────────────────────────

describe('POST /api/heatmap/collect — happy path', () => {
  test('returns 200 and stores a valid binary payload', async () => {
    mockStoreExists();
    mockInsertSuccess();

    const payload = buildZeroPayload(Number(VP_WIDTH), Number(VP_HEIGHT));

    const res = await baseRequest().send(payload);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });

    // The INSERT query should have been called once (after the auth SELECT).
    expect(mockQueryFn).toHaveBeenCalledTimes(2);
    const [insertSql, insertParams] = mockQueryFn.mock.calls[1];
    expect(insertSql).toMatch(/INSERT INTO heatmap_sessions/i);
    expect(insertParams[0]).toBe(STORE_ID);   // store_id
    expect(insertParams[1]).toBe(SESSION_ID); // session_id
    expect(Buffer.isBuffer(insertParams[2])).toBe(true); // grid_data (binary)
    expect(insertParams[3]).toBeGreaterThan(0); // grid_width
    expect(insertParams[4]).toBeGreaterThan(0); // grid_height
  });

  test('stores a payload with real click/move event counts', async () => {
    mockStoreExists();
    mockInsertSuccess();

    const cells = [
      { clicks: 10, moves: 50 },
      { clicks:  2, moves:  8 },
    ];
    // Build a 2-cell viewport (need 2 cells: 16px wide, 32px tall)
    const payload = buildRlePayload(cells);
    // Override originalSize to match 2 cells × 8 B = 16 B (already correct from helper)

    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({
        storeId:        STORE_ID,
        sessionId:      SESSION_ID,
        timestamp:      TIMESTAMP,
        viewportWidth:  '16',  // 1 cell wide
        viewportHeight: '32',  // 2 cells tall
      })
      .send(payload);

    expect(res.status).toBe(200);
    const insertParams = mockQueryFn.mock.calls[1][1];
    // eventCount = 10+50 + 2+8 = 70
    expect(insertParams[7]).toBe('70');
  });
});

// ── Authentication failures ───────────────────────────────────────────────────

describe('POST /api/heatmap/collect — auth failures', () => {
  test('returns 401 when storeId is missing', async () => {
    const payload = buildZeroPayload(16, 16);
    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({ sessionId: SESSION_ID, timestamp: TIMESTAMP,
               viewportWidth: '16', viewportHeight: '16' })
      .send(payload);

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/storeId/i);
  });

  test('returns 401 when Authorization header is missing', async () => {
    const payload = buildZeroPayload(16, 16);
    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .query({ storeId: STORE_ID, sessionId: SESSION_ID,
               timestamp: TIMESTAMP, viewportWidth: '16', viewportHeight: '16' })
      .send(payload);

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/Authorization/i);
  });

  test('returns 401 when store is not found in DB', async () => {
    mockStoreNotFound();

    const payload = buildZeroPayload(16, 16);
    const res = await baseRequest().send(payload);

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/credentials/i);
  });

  test('returns 401 for wrong collect_token', async () => {
    mockStoreNotFound(); // wrong token → no row returned

    const payload = buildZeroPayload(16, 16);
    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', 'Bearer wrong-token')
      .query({ storeId: STORE_ID, sessionId: SESSION_ID,
               timestamp: TIMESTAMP, viewportWidth: '16', viewportHeight: '16' })
      .send(payload);

    expect(res.status).toBe(401);
  });
});

// ── Oversized payload ─────────────────────────────────────────────────────────

describe('POST /api/heatmap/collect — oversized payload', () => {
  test('returns 413 for payload exceeding 10 MB', async () => {
    // The express.raw body parser rejects large bodies before auth runs.
    const oversized = Buffer.alloc(11 * 1024 * 1024, 0x48); // 11 MB

    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({ storeId: STORE_ID, sessionId: SESSION_ID,
               timestamp: TIMESTAMP, viewportWidth: '16', viewportHeight: '16' })
      .send(oversized);

    expect(res.status).toBe(413);
  });
});

// ── Decompression failures ────────────────────────────────────────────────────

describe('POST /api/heatmap/collect — decompression failures', () => {
  test('returns 400 for garbage binary body', async () => {
    mockStoreExists();

    const payload = buildGarbagePayload(16, 16);
    const res = await baseRequest().send(payload);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/decompression/i);
  });

  test('returns 400 for bad magic byte', async () => {
    mockStoreExists();

    const payload = buildBadMagicPayload([{ clicks: 0, moves: 0 }]);
    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({ storeId: STORE_ID, sessionId: SESSION_ID,
               timestamp: TIMESTAMP, viewportWidth: '16', viewportHeight: '16' })
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/decompression/i);
  });

  test('returns 400 for empty body', async () => {
    mockStoreExists();

    const res = await baseRequest().send(Buffer.alloc(0));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/empty/i);
  });
});

// ── Input validation ──────────────────────────────────────────────────────────

describe('POST /api/heatmap/collect — query param validation', () => {
  const validPayload = () => buildZeroPayload(16, 16);

  test('returns 400 for non-UUID sessionId', async () => {
    mockStoreExists();
    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({ storeId: STORE_ID, sessionId: 'not-a-uuid',
               timestamp: TIMESTAMP, viewportWidth: '16', viewportHeight: '16' })
      .send(validPayload());

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/sessionId/i);
  });

  test('returns 400 for UUID v1 sessionId (must be v4)', async () => {
    mockStoreExists();
    const uuidV1 = 'c9bf9e57-1685-11ee-be56-0242ac120002';
    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({ storeId: STORE_ID, sessionId: uuidV1,
               timestamp: TIMESTAMP, viewportWidth: '16', viewportHeight: '16' })
      .send(validPayload());

    expect(res.status).toBe(400);
  });

  test('returns 400 for missing timestamp', async () => {
    mockStoreExists();
    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({ storeId: STORE_ID, sessionId: SESSION_ID,
               viewportWidth: '16', viewportHeight: '16' })
      .send(validPayload());

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/timestamp/i);
  });

  test('returns 400 for viewport width > 4096', async () => {
    mockStoreExists();
    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({ storeId: STORE_ID, sessionId: SESSION_ID,
               timestamp: TIMESTAMP, viewportWidth: '9999', viewportHeight: '16' })
      .send(validPayload());

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/viewport/i);
  });

  test('returns 400 when decompressed grid size mismatches reported viewport', async () => {
    mockStoreExists();
    // Payload built for 16×16 but we claim viewport is 32×32
    const payload = buildZeroPayload(16, 16);
    const res = await request(app)
      .post('/api/heatmap/collect')
      .set('Content-Type', 'application/octet-stream')
      .set('Authorization', `Bearer ${COLLECT_TOKEN}`)
      .query({ storeId: STORE_ID, sessionId: SESSION_ID,
               timestamp: TIMESTAMP, viewportWidth: '32', viewportHeight: '32' })
      .send(payload);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/grid/i);
  });
});

// ── Database error handling ───────────────────────────────────────────────────

describe('POST /api/heatmap/collect — database error handling', () => {
  test('returns 500 when INSERT throws', async () => {
    mockStoreExists();
    mockQueryFn.mockRejectedValueOnce(new Error('DB connection lost'));

    const payload = buildZeroPayload(Number(VP_WIDTH), Number(VP_HEIGHT));
    const res = await baseRequest().send(payload);

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/failed to store/i);
  });

  test('returns 500 when auth query throws', async () => {
    mockQueryFn.mockRejectedValueOnce(new Error('timeout'));

    const payload = buildZeroPayload(16, 16);
    const res = await baseRequest().send(payload);

    expect(res.status).toBe(500);
  });
});

// ── Batch integrity ───────────────────────────────────────────────────────────

describe('POST /api/heatmap/collect — batch integrity', () => {
  test('each request results in exactly one DB INSERT', async () => {
    const N = 5;

    for (let i = 0; i < N; i++) {
      mockStoreExists();
      mockInsertSuccess();
    }

    const payload = buildZeroPayload(Number(VP_WIDTH), Number(VP_HEIGHT));

    for (let i = 0; i < N; i++) {
      const res = await baseRequest().send(payload);
      expect(res.status).toBe(200);
    }

    // N SELECT (auth) + N INSERT = 2N calls total
    const insertCalls = mockQueryFn.mock.calls.filter(([sql]: [string]) =>
      /INSERT INTO heatmap_sessions/i.test(sql)
    );
    expect(insertCalls).toHaveLength(N);
  });
});
