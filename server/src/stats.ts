/**
 * stats.ts — Full statistics aggregation
 *
 * Produces the richer stats object served by GET /api/heatmap/:storeId/stats.
 * All functions are pure (no I/O) so they are trivially testable.
 *
 * Cell layout in the merged LE buffer (from grid.ts):
 *   [clicks : u32 LE][moves : u32 LE]  — 8 bytes per cell, row-major.
 *
 * Heat formula (mirrors lib.rs):
 *   heat = clicks * 1.0 + moves * 0.2
 *
 * Invariants maintained throughout:
 *   averageHeat  <= maxHeatValue
 *   scrollDepthAvg in [0, 100]
 *   topRegions sorted descending by heatValue, length <= 10
 *   all numeric fields >= 0
 */

// ── Constants ─────────────────────────────────────────────────────────────────

const WEIGHT_CLICK = 1.0;
const WEIGHT_MOVE  = 0.2;

/** Number of top regions returned (matches Wasm report spec). */
const TOP_REGIONS_COUNT = 10;

/** Bytes per cell in the merged LE buffer. */
const LE_BYTES_PER_CELL = 8;

// ── Public types ──────────────────────────────────────────────────────────────

export interface StatsTopRegion {
  /** Zero-based grid row (y-axis). */
  gridRow:          number;
  /** Zero-based grid column (x-axis). */
  gridCol:          number;
  heatValue:        number;
  clickCount:       number;
  /** Human-readable estimate of the page element at this position. */
  estimatedElement: string;
}

export interface StatsResponse {
  totalClicks:        number;
  totalMoves:         number;
  maxHeatValue:       number;
  averageHeat:        number;
  topRegions:         StatsTopRegion[];
  /** Estimated scroll depth in percent [0, 100], derived from deepest active row. */
  scrollDepthAvg:     number;
  sessionCount:       number;
  /** ISO 8601 timestamp of when these stats were computed. */
  timestampGenerated: string;
}

// ── Element estimation ────────────────────────────────────────────────────────

/**
 * Estimate the likely page element at a grid position using layout heuristics.
 *
 * Vertical bands (fraction of grid height):
 *   0   – 20%  → "Hero/Header"      (above the fold title / nav)
 *   20% – 40%  → "Product Cards"    (primary product listing)
 *   40% – 70%  → middle zone        (refined by column below)
 *   70% – 100% → "Footer/CTA"       (add-to-cart / footer content)
 *
 * Horizontal refinement (middle 40–70% zone only):
 *   col > 80%              → "Sidebar"        (cart widget / filters)
 *   col 35% – 65%          → "Main Content"   (product detail / description)
 *   col < 35%              → "Navigation"     (breadcrumbs / left nav)
 *
 * The result is best-effort; callers should treat it as advisory.
 */
export function estimateElement(
  col:        number,
  row:        number,
  gridWidth:  number,
  gridHeight: number
): string {
  if (gridWidth <= 0 || gridHeight <= 0) return 'Unknown';

  const rowFrac = row / gridHeight;
  const colFrac = col / gridWidth;

  // Vertical zone takes precedence.
  if (rowFrac < 0.20) return 'Hero/Header';
  if (rowFrac < 0.40) return 'Product Cards';
  if (rowFrac >= 0.70) return 'Footer/CTA';

  // Middle zone (40–70%): distinguish by horizontal position.
  if (colFrac > 0.80)                        return 'Sidebar';
  if (colFrac >= 0.35 && colFrac <= 0.65)    return 'Main Content';
  return 'Navigation';
}

// ── Scroll depth estimation ───────────────────────────────────────────────────

/**
 * Approximate how far down the page users scrolled by finding the deepest
 * grid row that has any recorded events (clicks or moves).
 *
 * Returns a value in [0, 100]:
 *   0   → no activity anywhere
 *   100 → activity reached the bottom row
 *
 * This is derived entirely from the merged grid buffer and therefore requires
 * no separate scroll-events table.
 */
export function estimateScrollDepth(
  leBuf:      Buffer,
  gridWidth:  number,
  gridHeight: number
): number {
  if (gridHeight === 0 || gridWidth === 0 || leBuf.length === 0) return 0;

  const cellCount = gridWidth * gridHeight;
  let   maxActiveRow = -1;

  for (let i = 0; i < cellCount; i++) {
    const offset = i * LE_BYTES_PER_CELL;
    if (offset + LE_BYTES_PER_CELL > leBuf.length) break;

    const clicks = leBuf.readUInt32LE(offset);
    const moves  = leBuf.readUInt32LE(offset + 4);

    if (clicks > 0 || moves > 0) {
      const row = Math.floor(i / gridWidth);
      if (row > maxActiveRow) maxActiveRow = row;
    }
  }

  if (maxActiveRow === -1) return 0;

  // Express as percentage: bottom edge of the deepest active row.
  const depth = ((maxActiveRow + 1) / gridHeight) * 100;
  return round2(Math.min(depth, 100));
}

// ── Full statistics ───────────────────────────────────────────────────────────

/**
 * Compute the complete statistics object from a merged LE buffer.
 *
 * @param leBuf        Merged LE u32 buffer from grid.mergeRawBuffers()
 * @param gridWidth    Number of grid columns
 * @param gridHeight   Number of grid rows
 * @param sessionCount Number of sessions contributing to the buffer
 *
 * Handles edge cases explicitly:
 *   - Empty buffer / zero dimensions → all-zero stats
 *   - Single hot cell → topRegions of length 1
 *   - More than TOP_REGIONS_COUNT active cells → capped at 10
 *   - averageHeat is floored at 0 and capped at maxHeatValue (invariant)
 */
export function computeFullStats(
  leBuf:        Buffer,
  gridWidth:    number,
  gridHeight:   number,
  sessionCount: number
): StatsResponse {
  const cellCount = gridWidth * gridHeight;

  // Edge case: no grid data at all.
  if (cellCount === 0 || leBuf.length === 0) {
    return zeroStats(sessionCount);
  }

  let totalClicks = 0;
  let totalMoves  = 0;
  let maxHeat     = 0;
  let heatSum     = 0;

  // Collect every active cell for sorting; inactive cells contribute to averages
  // but are not included in topRegions.
  type CellEntry = { row: number; col: number; clicks: number; moves: number; heat: number };
  const activeRegions: CellEntry[] = [];

  for (let i = 0; i < cellCount; i++) {
    const offset = i * LE_BYTES_PER_CELL;
    if (offset + LE_BYTES_PER_CELL > leBuf.length) break;

    const clicks = leBuf.readUInt32LE(offset);
    const moves  = leBuf.readUInt32LE(offset + 4);
    const heat   = clicks * WEIGHT_CLICK + moves * WEIGHT_MOVE;

    totalClicks += clicks;
    totalMoves  += moves;
    heatSum     += heat;
    if (heat > maxHeat) maxHeat = heat;

    if (heat > 0) {
      activeRegions.push({
        row:    Math.floor(i / gridWidth),
        col:    i % gridWidth,
        clicks,
        moves,
        heat,
      });
    }
  }

  // Sort descending by heat; break ties by click count (more clicks → hotter).
  activeRegions.sort((a, b) => b.heat - a.heat || b.clicks - a.clicks);

  const topRegions: StatsTopRegion[] = activeRegions
    .slice(0, TOP_REGIONS_COUNT)
    .map((r) => ({
      gridRow:          r.row,
      gridCol:          r.col,
      heatValue:        round4(r.heat),
      clickCount:       r.clicks,
      estimatedElement: estimateElement(r.col, r.row, gridWidth, gridHeight),
    }));

  // averageHeat over ALL cells (including zero cells) so it's comparable across grids.
  const rawAvg     = cellCount > 0 ? heatSum / cellCount : 0;
  // Clamp to [0, maxHeat] to preserve invariant: avg <= max.
  const averageHeat = Math.min(Math.max(rawAvg, 0), maxHeat);

  const scrollDepthAvg = estimateScrollDepth(leBuf, gridWidth, gridHeight);

  return {
    totalClicks,
    totalMoves,
    maxHeatValue:       round4(maxHeat),
    averageHeat:        round4(averageHeat),
    topRegions,
    scrollDepthAvg,
    sessionCount,
    timestampGenerated: new Date().toISOString(),
  };
}

/** Zero-value stats for stores with no session data. */
export function zeroStats(sessionCount = 0): StatsResponse {
  return {
    totalClicks:        0,
    totalMoves:         0,
    maxHeatValue:       0,
    averageHeat:        0,
    topRegions:         [],
    scrollDepthAvg:     0,
    sessionCount,
    timestampGenerated: new Date().toISOString(),
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
