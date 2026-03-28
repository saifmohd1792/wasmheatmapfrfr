/**
 * Manual mock for src/cache.ts.
 * jest.config.js maps all imports of the cache module to this file so no real
 * Redis connection is made during tests.
 *
 * Usage in tests:
 *   import { mockGetGrid, mockGetStats, ... } from './__mocks__/cache';
 *
 *   mockGetGrid.mockResolvedValueOnce(null);       // cache miss
 *   mockGetStats.mockResolvedValueOnce('{"..."}'); // cache hit
 */

// ── Grid cache mocks ──────────────────────────────────────────────────────────

export const mockGetGrid    = jest.fn<Promise<string | null>, [string]>();
export const mockSetGrid    = jest.fn<Promise<void>, [string, string]>();
export const mockInvalidate = jest.fn<Promise<void>, [string]>();

export async function getCachedGrid(storeId: string): Promise<string | null> {
  return mockGetGrid(storeId);
}
export async function setCachedGrid(storeId: string, json: string): Promise<void> {
  return mockSetGrid(storeId, json);
}
export async function invalidateGridCache(storeId: string): Promise<void> {
  return mockInvalidate(storeId);
}

// ── Stats cache mocks ─────────────────────────────────────────────────────────

export const mockGetStats          = jest.fn<Promise<string | null>, [string]>();
export const mockSetStats          = jest.fn<Promise<void>, [string, string]>();
export const mockInvalidateStats   = jest.fn<Promise<void>, [string]>();

export async function getCachedStats(storeId: string): Promise<string | null> {
  return mockGetStats(storeId);
}
export async function setCachedStats(storeId: string, json: string): Promise<void> {
  return mockSetStats(storeId, json);
}
export async function invalidateStatsCache(storeId: string): Promise<void> {
  return mockInvalidateStats(storeId);
}

// ── Exported constants ────────────────────────────────────────────────────────

export const GRID_TTL_SECONDS  = 60;
export const STATS_TTL_SECONDS = 300;

// ── Reset all mocks between tests ─────────────────────────────────────────────
beforeEach(() => {
  mockGetGrid.mockReset();
  mockSetGrid.mockReset();
  mockInvalidate.mockReset();
  mockGetStats.mockReset();
  mockSetStats.mockReset();
  mockInvalidateStats.mockReset();

  // Sensible defaults: all cache misses, all writes succeed.
  mockGetGrid.mockResolvedValue(null);
  mockSetGrid.mockResolvedValue(undefined);
  mockInvalidate.mockResolvedValue(undefined);
  mockGetStats.mockResolvedValue(null);
  mockSetStats.mockResolvedValue(undefined);
  mockInvalidateStats.mockResolvedValue(undefined);
});
