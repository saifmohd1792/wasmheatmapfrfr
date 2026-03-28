/**
 * routes/heatmap.ts
 *
 * POST /api/heatmap/collect
 *   Receive a compressed grid binary, validate, persist, and invalidate caches.
 *
 * GET  /api/heatmap/:storeId/stats
 *   Return rich aggregated statistics (5-minute cache).
 *
 * GET  /api/heatmap/:storeId
 *   Return raw merged grid + basic stats (60-second cache).
 *
 * Both GET routes require:
 *   Authorization: Bearer <collect_token>
 */

import { Router, Request, Response, NextFunction } from 'express';
import { validate as isValidUuid, version as uuidVersion } from 'uuid';
import { validateStoreAuth, validateStoreAuthParam } from '../middleware/auth';
import { heatmapCollectRateLimit }                   from '../middleware/rateLimit';
import {
  decompress,
  validateGridDimensions,
  countEvents,
}                                                    from '../compression';
import { query }                                     from '../db/index';
import {
  getCachedGrid,
  setCachedGrid,
  invalidateGridCache,
  getCachedStats,
  setCachedStats,
  invalidateStatsCache,
  GRID_TTL_SECONDS,
  STATS_TTL_SECONDS,
}                                                    from '../cache';
import {
  CELL_SIZE,
  mergeRawBuffers,
  buildMergedGrid,
  buildEmptyGrid,
}                                                    from '../grid';
import { computeFullStats, zeroStats }               from '../stats';

const router = Router();

// ── Module constants ──────────────────────────────────────────────────────────

/** 10 MB -- matches MAX_PAYLOAD_BYTES in lib.rs and the body-parser limit. */
const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024;

/**
 * Maximum sessions fetched and merged per request.
 * Guards against unbounded memory use on high-traffic stores.
 */
const MAX_SESSIONS_TO_MERGE = 1_000;

/**
 * Minimal storeId format: alphanumerics + dots + hyphens + underscores.
 * Shopify store IDs look like "mystore.myshopify.com".
 */
const STORE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,253}$/;

// ── Shared grid reconstruction ────────────────────────────────────────────────

interface ReconstructedGrid {
  leBuf:        Buffer;
  gridWidth:    number;
  gridHeight:   number;
  sessionCount: number;
  lastUpdated:  string;
}

/**
 * Fetch all sessions for a store from the DB (matching the most recent
 * session's grid dimensions), decompress each one, and merge them into a
 * single LE u32 buffer.
 *
 * Returns `null` when the store has zero sessions.
 * Throws on unrecoverable DB or merge errors so callers can return 500.
 * Logs a warning and skips individual sessions that fail to decompress.
 */
async function reconstructGrid(storeId: string): Promise<ReconstructedGrid | null> {
  const result = await query<{
    grid_data:   Buffer;
    grid_width:  number;
    grid_height: number;
    received_at: Date;
  }>(
    `SELECT
       s.grid_data,
       s.grid_width,
       s.grid_height,
       s.received_at
     FROM heatmap_sessions s
     WHERE s.store_id = $1
       AND (s.grid_width, s.grid_height) = (
         SELECT grid_width, grid_height
           FROM heatmap_sessions
          WHERE store_id = $1
          ORDER BY received_at DESC
          LIMIT 1
       )
     ORDER BY s.received_at DESC
     LIMIT $2`,
    [storeId, MAX_SESSIONS_TO_MERGE]
  );

  if (result.rows.length === 0) return null;

  const { grid_width: gridWidth, grid_height: gridHeight } = result.rows[0];
  const lastUpdated = result.rows[0].received_at.toISOString();

  const rawBuffers: Buffer[] = [];
  for (const row of result.rows) {
    try {
      rawBuffers.push(decompress(row.grid_data));
    } catch (err) {
      console.warn(
        `[heatmap] skipping corrupt session blob for store ${storeId}:`,
        (err as Error).message
      );
    }
  }

  if (rawBuffers.length === 0) {
    throw new Error('All sessions failed to decompress');
  }

  const leBuf = mergeRawBuffers(rawBuffers, gridWidth, gridHeight);
  return { leBuf, gridWidth, gridHeight, sessionCount: rawBuffers.length, lastUpdated };
}

/** Inline storeId format check used by both GET routes. */
function validateStoreIdParam(
  req:  Request,
  res:  Response,
  next: NextFunction
): void {
  const { storeId } = req.params;
  if (!storeId || !STORE_ID_RE.test(storeId)) {
    res.status(400).json({
      error: 'Invalid storeId format: must be 1-255 characters (alphanumeric, dots, hyphens, underscores)',
    });
    return;
  }
  next();
}

// ============================================================================
// POST /collect
// ============================================================================

router.post(
  '/collect',
  heatmapCollectRateLimit,
  validateStoreAuth,
  async (req: Request, res: Response): Promise<void> => {

    // -- 1. Validate query parameters -----------------------------------------
    const qs = req.query as Record<string, string | undefined>;

    const { sessionId } = qs;
    if (!sessionId || !isValidUuid(sessionId) || uuidVersion(sessionId) !== 4) {
      res.status(400).json({
        error: 'Invalid sessionId: must be a UUID v4',
      });
      return;
    }

    const ts = Number(qs.timestamp);
    if (!qs.timestamp || !Number.isFinite(ts) || ts <= 0) {
      res.status(400).json({
        error: 'Invalid timestamp: must be a positive Unix millisecond timestamp',
      });
      return;
    }

    const vpWidth  = parseInt(qs.viewportWidth  ?? '', 10);
    const vpHeight = parseInt(qs.viewportHeight ?? '', 10);
    if (isNaN(vpWidth) || isNaN(vpHeight) ||
        vpWidth <= 0 || vpHeight <= 0 || vpWidth > 4096 || vpHeight > 4096) {
      res.status(400).json({
        error: 'Invalid viewportWidth or viewportHeight: must be positive integers in 1-4096',
      });
      return;
    }

    // -- 2. Validate binary body ----------------------------------------------
    const body = req.body as Buffer | undefined;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      res.status(400).json({ error: 'Empty or missing request body (expected application/octet-stream)' });
      return;
    }
    if (body.length > MAX_PAYLOAD_BYTES) {
      res.status(413).json({
        error: `Payload too large: ${body.length} B exceeds 10 MB limit`,
      });
      return;
    }

    // -- 3. Decompress --------------------------------------------------------
    let raw: Buffer;
    try {
      raw = decompress(body);
    } catch (err) {
      res.status(400).json({ error: `Decompression failed: ${(err as Error).message}` });
      return;
    }

    // -- 4. Validate grid dimensions (server-calculated) ----------------------
    let gridWidth: number, gridHeight: number, cellCount: number;
    try {
      ({ gridWidth, gridHeight, cellCount } = validateGridDimensions(raw, vpWidth, vpHeight));
    } catch (err) {
      res.status(400).json({ error: `Grid validation failed: ${(err as Error).message}` });
      return;
    }

    // -- 5. Tally events ------------------------------------------------------
    const eventCount = countEvents(raw, cellCount);

    // -- 6. Persist -----------------------------------------------------------
    try {
      await query(
        `INSERT INTO heatmap_sessions (
           store_id, session_id, grid_data,
           grid_width, grid_height, viewport_width, viewport_height,
           event_count, received_at, ip_address, user_agent
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8,
           to_timestamp($9::double precision / 1000),
           $10::inet, $11
         )`,
        [
          req.storeId, sessionId, body,
          gridWidth, gridHeight, vpWidth, vpHeight,
          eventCount.toString(), ts,
          req.ip ?? null, req.headers['user-agent'] ?? null,
        ]
      );
    } catch (err) {
      console.error('[heatmap/collect] DB insert error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to store session data' });
      return;
    }

    // -- 7. Invalidate both caches so next GET/stats reflect this session -----
    await Promise.all([
      invalidateGridCache(req.storeId!),
      invalidateStatsCache(req.storeId!),
    ]);

    res.status(200).json({ ok: true });
  }
);

// ============================================================================
// GET /:storeId/stats
// ============================================================================
//
// NOTE: This route is defined BEFORE GET /:storeId so Express evaluates the
// more specific two-segment path first.  In practice Express distinguishes
// them by path structure regardless of order, but explicit ordering is clearer.

/**
 * GET /api/heatmap/:storeId/stats
 *
 * Response (200):
 * {
 *   totalClicks        : number,
 *   totalMoves         : number,
 *   maxHeatValue       : number,
 *   averageHeat        : number,      // <= maxHeatValue (invariant)
 *   topRegions         : [            // <= 10, sorted descending by heatValue
 *     { gridRow, gridCol, heatValue, clickCount, estimatedElement }
 *   ],
 *   scrollDepthAvg     : number,      // 0-100 percent
 *   sessionCount       : number,
 *   timestampGenerated : string       // ISO 8601 generation time
 * }
 *
 * 200 with zero-value body  — store exists but has no sessions
 * 400                       — invalid storeId format
 * 401                       — missing / invalid credentials
 * 404                       — no data for store (empty stats body included)
 * 500                       — server / DB error
 */
router.get(
  '/:storeId/stats',
  validateStoreIdParam,
  validateStoreAuthParam,
  async (req: Request, res: Response): Promise<void> => {
    const { storeId } = req.params;

    // -- 1. Stats cache lookup -------------------------------------------------
    const cached = await getCachedStats(storeId);
    if (cached !== null) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('Cache-Control', `public, max-age=${STATS_TTL_SECONDS}`);
      res.status(200).json(JSON.parse(cached));
      return;
    }

    // -- 2. Reconstruct grid from DB ------------------------------------------
    let grid: ReconstructedGrid | null;
    try {
      grid = await reconstructGrid(storeId);
    } catch (err) {
      console.error('[heatmap/stats] reconstruction error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to reconstruct heatmap data' });
      return;
    }

    // -- 3. No data yet -------------------------------------------------------
    if (grid === null) {
      const empty = zeroStats(0);
      res.status(404).json(empty);
      return;
    }

    // -- 4. Compute full stats ------------------------------------------------
    const stats = computeFullStats(
      grid.leBuf,
      grid.gridWidth,
      grid.gridHeight,
      grid.sessionCount
    );

    // -- 5. Cache for 5 min then return ---------------------------------------
    await setCachedStats(storeId, JSON.stringify(stats));

    res.setHeader('X-Cache', 'MISS');
    res.setHeader('Cache-Control', `public, max-age=${STATS_TTL_SECONDS}`);
    res.status(200).json(stats);
  }
);

// ============================================================================
// GET /:storeId
// ============================================================================

/**
 * GET /api/heatmap/:storeId
 *
 * Response (200):
 * {
 *   gridData     : string,   // base64 LE Uint32Array [clicks_0, moves_0, ...]
 *   gridWidth    : number,
 *   gridHeight   : number,
 *   cellSize     : number,   // always 16
 *   lastUpdated  : string,
 *   sessionCount : number,
 *   totalEvents  : string,   // BigInt as string
 *   stats        : { totalClicks, totalMoves, maxHeat, avgHeat, topRegions }
 * }
 */
router.get(
  '/:storeId',
  validateStoreIdParam,
  validateStoreAuthParam,
  async (req: Request, res: Response): Promise<void> => {
    const { storeId } = req.params;

    // -- 1. Grid cache lookup -------------------------------------------------
    const cached = await getCachedGrid(storeId);
    if (cached !== null) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('Cache-Control', `public, max-age=${GRID_TTL_SECONDS}`);
      res.status(200).json(JSON.parse(cached));
      return;
    }

    // -- 2. Reconstruct grid from DB ------------------------------------------
    let grid: ReconstructedGrid | null;
    try {
      grid = await reconstructGrid(storeId);
    } catch (err) {
      console.error('[heatmap/get] reconstruction error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to reconstruct heatmap data' });
      return;
    }

    // -- 3. No data yet -------------------------------------------------------
    if (grid === null) {
      const empty = buildEmptyGrid();
      res.status(404).json({
        ...empty,
        totalEvents:  empty.totalEvents.toString(),
        cellSize:     CELL_SIZE,
        lastUpdated:  null,
        sessionCount: 0,
      });
      return;
    }

    // -- 4. Build and cache response ------------------------------------------
    const merged = buildMergedGrid(grid.leBuf, grid.gridWidth, grid.gridHeight);

    const responseBody = {
      gridData:     merged.gridData,
      gridWidth:    merged.gridWidth,
      gridHeight:   merged.gridHeight,
      cellSize:     CELL_SIZE,
      lastUpdated:  grid.lastUpdated,
      sessionCount: grid.sessionCount,
      totalEvents:  merged.totalEvents.toString(),
      stats:        merged.stats,
    };

    await setCachedGrid(storeId, JSON.stringify(responseBody));

    res.setHeader('X-Cache', 'MISS');
    res.setHeader('Cache-Control', `public, max-age=${GRID_TTL_SECONDS}`);
    res.status(200).json(responseBody);
  }
);

export default router;
