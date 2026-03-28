/**
 * cache.ts — Redis-backed grid and stats cache
 *
 * Grid cache  — key: heatmap:{storeId}:grid  — TTL: 60 s
 * Stats cache — key: heatmap:{storeId}:stats — TTL: 300 s (5 min)
 *
 * All operations are wrapped in try/catch so a Redis outage degrades
 * gracefully — every miss simply falls through to the database.
 */

import Redis from 'ioredis';

// ── Client ────────────────────────────────────────────────────────────────────

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

/**
 * lazyConnect: don't throw at startup if Redis is unavailable.
 * enableOfflineQueue: false — fail fast instead of queueing indefinitely.
 * maxRetriesPerRequest: 1 — a single retry before erroring.
 */
const redis = new Redis(REDIS_URL, {
  lazyConnect:          true,
  enableOfflineQueue:   false,
  maxRetriesPerRequest: 1,
  connectTimeout:       2_000,
});

redis.on('error', (err: Error) => {
  // Only log, never crash — cache is a performance layer, not a hard dependency.
  console.error('[cache] Redis error:', err.message);
});

// ── TTL constants (exported so routes can set Cache-Control headers) ──────────

/** Grid cache TTL: 60 seconds. */
export const GRID_TTL_SECONDS = 60;

/** Stats cache TTL: 5 minutes (stats change less frequently than raw grids). */
export const STATS_TTL_SECONDS = 300;

// ── Key builders ──────────────────────────────────────────────────────────────

function gridKey(storeId: string): string {
  return `heatmap:${storeId}:grid`;
}

function statsKey(storeId: string): string {
  return `heatmap:${storeId}:stats`;
}

// ── Grid cache ────────────────────────────────────────────────────────────────

/**
 * Retrieve a cached grid-response JSON string.
 * Returns `null` on cache miss OR any Redis error.
 */
export async function getCachedGrid(storeId: string): Promise<string | null> {
  try {
    return await redis.get(gridKey(storeId));
  } catch {
    return null;
  }
}

/**
 * Store a grid-response JSON string with a 60-second TTL.
 * Silently swallows errors so a write failure never breaks a response.
 */
export async function setCachedGrid(storeId: string, json: string): Promise<void> {
  try {
    await redis.set(gridKey(storeId), json, 'EX', GRID_TTL_SECONDS);
  } catch {
    // acceptable
  }
}

/**
 * Delete the cached grid for a store.
 * Called by POST /collect after a successful insert.
 */
export async function invalidateGridCache(storeId: string): Promise<void> {
  try {
    await redis.del(gridKey(storeId));
  } catch {
    // acceptable — TTL will expire it naturally
  }
}

// ── Stats cache ───────────────────────────────────────────────────────────────

/**
 * Retrieve a cached stats-response JSON string.
 * Returns `null` on cache miss OR any Redis error.
 */
export async function getCachedStats(storeId: string): Promise<string | null> {
  try {
    return await redis.get(statsKey(storeId));
  } catch {
    return null;
  }
}

/**
 * Store a stats-response JSON string with a 5-minute TTL.
 * Stats are more expensive to recompute than raw grids, so a longer TTL
 * is used to amortise the cost across more requests.
 */
export async function setCachedStats(storeId: string, json: string): Promise<void> {
  try {
    await redis.set(statsKey(storeId), json, 'EX', STATS_TTL_SECONDS);
  } catch {
    // acceptable
  }
}

/**
 * Delete the cached stats for a store.
 * Called alongside invalidateGridCache on each successful collect so that
 * the next /stats request reflects the newly ingested session.
 */
export async function invalidateStatsCache(storeId: string): Promise<void> {
  try {
    await redis.del(statsKey(storeId));
  } catch {
    // acceptable — TTL will expire it naturally
  }
}

export default redis;
