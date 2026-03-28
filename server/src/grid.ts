/**
 * grid.ts — Grid merge, serialisation, and statistics
 *
 * All binary cell data uses the format produced by compression.ts:
 *   [click_count : u32 BE][move_count : u32 BE]  — 8 bytes per cell, row-major.
 *
 * The gridData field returned to clients is a base64-encoded LE Uint32Array:
 *   [clicks_0, moves_0, clicks_1, moves_1, … clicks_N-1, moves_N-1]
 * so the dashboard can do:
 *   const u32 = new Uint32Array(Buffer.from(base64, 'base64').buffer);
 */

// ── Constants (must match lib.rs / compression.ts) ────────────────────────────

/** Pixel size of one grid cell. */
export const CELL_SIZE = 16;

/** Heat weights — click contributes 1.0, pointer-move 0.2. */
const WEIGHT_CLICK = 1.0;
const WEIGHT_MOVE  = 0.2;

/** Number of u32s per cell in the serialised output (click + move). */
const U32_PER_CELL = 2;

/** Bytes per cell in the raw BE buffer. */
const RAW_BYTES_PER_CELL = 8;

/** Number of top-region entries returned in stats. */
const TOP_REGIONS_COUNT = 10;

// ── Public types ──────────────────────────────────────────────────────────────

export interface TopRegion {
  col:        number;
  row:        number;
  clickCount: number;
  moveCount:  number;
  heat:       number;
}

export interface GridStats {
  totalClicks:  number;
  totalMoves:   number;
  maxHeat:      number;
  avgHeat:      number;
  topRegions:   TopRegion[];
}

export interface MergedGrid {
  /** Base64-encoded LE Uint32Array — pairs of [clicks, moves] per cell. */
  gridData:     string;
  gridWidth:    number;
  gridHeight:   number;
  cellCount:    number;
  /** Sum of click_count + move_count across all cells (from merged data). */
  totalEvents:  bigint;
  stats:        GridStats;
}

// ── Merge ─────────────────────────────────────────────────────────────────────

/**
 * Merge one or more raw decompressed cell buffers (BE u32 pairs) that all
 * share the same grid dimensions by summing click and move counts per cell.
 *
 * Returns a LE-encoded Buffer of [clicks_0, moves_0, … clicks_N-1, moves_N-1]
 * ready for base64 encoding.
 *
 * Throws if any buffer has an unexpected length for the given dimensions.
 */
export function mergeRawBuffers(
  rawBuffers: Buffer[],
  gridWidth:  number,
  gridHeight: number
): Buffer {
  const cellCount    = gridWidth * gridHeight;
  const expectedSize = cellCount * RAW_BYTES_PER_CELL;

  // Accumulate into BigInt arrays to handle per-cell saturation cleanly.
  const clicks = new BigInt64Array(cellCount);
  const moves  = new BigInt64Array(cellCount);

  for (const buf of rawBuffers) {
    if (buf.length !== expectedSize) {
      throw new Error(
        `raw buffer size mismatch: got ${buf.length} B, ` +
        `expected ${expectedSize} B for ${gridWidth}×${gridHeight} grid`
      );
    }
    for (let i = 0; i < cellCount; i++) {
      clicks[i] += BigInt(buf.readUInt32BE(i * RAW_BYTES_PER_CELL));
      moves[i]  += BigInt(buf.readUInt32BE(i * RAW_BYTES_PER_CELL + 4));
    }
  }

  // Serialise as LE u32 pairs — one pair per cell.
  const out = Buffer.allocUnsafe(cellCount * U32_PER_CELL * 4);
  for (let i = 0; i < cellCount; i++) {
    // Clamp to u32 max in case of extreme accumulation.
    const c = clicks[i] > 0xFFFF_FFFFn ? 0xFFFF_FFFF : Number(clicks[i]);
    const m = moves[i]  > 0xFFFF_FFFFn ? 0xFFFF_FFFF : Number(moves[i]);
    out.writeUInt32LE(c, i * 8);
    out.writeUInt32LE(m, i * 8 + 4);
  }
  return out;
}

/**
 * Base64-encode a merged LE buffer (the value stored in `gridData`).
 */
export function encodeGridData(leBuf: Buffer): string {
  return leBuf.toString('base64');
}

// ── Statistics ────────────────────────────────────────────────────────────────

/**
 * Compute summary statistics from a merged LE buffer.
 * Also returns totalEvents (= sum of all clicks + moves) as a bigint.
 */
export function computeStats(
  leBuf:     Buffer,
  gridWidth: number,
  gridHeight: number
): { stats: GridStats; totalEvents: bigint } {
  const cellCount = gridWidth * gridHeight;

  let totalClicks = 0;
  let totalMoves  = 0;
  let totalEvents = 0n;
  let maxHeat     = 0;
  let heatSum     = 0;

  const regions: TopRegion[] = [];

  for (let i = 0; i < cellCount; i++) {
    const clicks = leBuf.readUInt32LE(i * 8);
    const moves  = leBuf.readUInt32LE(i * 8 + 4);
    const heat   = clicks * WEIGHT_CLICK + moves * WEIGHT_MOVE;

    totalClicks += clicks;
    totalMoves  += moves;
    totalEvents += BigInt(clicks) + BigInt(moves);
    heatSum     += heat;
    if (heat > maxHeat) maxHeat = heat;

    if (heat > 0) {
      const col = i % gridWidth;
      const row = Math.floor(i / gridWidth);
      regions.push({ col, row, clickCount: clicks, moveCount: moves, heat });
    }
  }

  // Sort descending by heat, keep top N.
  regions.sort((a, b) => b.heat - a.heat);
  const topRegions = regions.slice(0, TOP_REGIONS_COUNT);

  const avgHeat = cellCount > 0 ? heatSum / cellCount : 0;

  return {
    stats: {
      totalClicks,
      totalMoves,
      maxHeat:    round4(maxHeat),
      avgHeat:    round4(avgHeat),
      topRegions: topRegions.map((r) => ({ ...r, heat: round4(r.heat) })),
    },
    totalEvents,
  };
}

/** Build a MergedGrid from already-merged LE buffer + grid dimensions. */
export function buildMergedGrid(
  leBuf:     Buffer,
  gridWidth: number,
  gridHeight: number
): MergedGrid {
  const { stats, totalEvents } = computeStats(leBuf, gridWidth, gridHeight);
  return {
    gridData:    encodeGridData(leBuf),
    gridWidth,
    gridHeight,
    cellCount:   gridWidth * gridHeight,
    totalEvents,
    stats,
  };
}

/**
 * Build an empty MergedGrid (zero-filled) for stores with no sessions.
 * gridWidth / gridHeight default to 0 to signal "no data collected yet".
 */
export function buildEmptyGrid(): MergedGrid {
  return {
    gridData:    Buffer.alloc(0).toString('base64'),
    gridWidth:   0,
    gridHeight:  0,
    cellCount:   0,
    totalEvents: 0n,
    stats: {
      totalClicks: 0,
      totalMoves:  0,
      maxHeat:     0,
      avgHeat:     0,
      topRegions:  [],
    },
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
