/**
 * e2e/support/binary.ts
 *
 * Node.js-side RLE binary encoder that mirrors the format produced by
 * packages/engine-wasm/src/lib.rs → get_grid_data().
 *
 * Binary format (matches compression.ts / lib.rs exactly):
 *
 *   Header (8 bytes):
 *     [0]    Magic     0x48 ('H')
 *     [1]    Version   0x01
 *     [2]    Comp      0x00  (RLE)
 *     [3]    Reserved  0x00
 *     [4–7]  u32 BE    original (uncompressed) byte count = cellCount × 8
 *
 *   RLE payload (N runs × 10 bytes each):
 *     [0–1]  count  u16 BE   — number of consecutive identical cells (1–65535)
 *     [2–5]  click  u32 BE   — click_count for this run
 *     [6–9]  move   u32 BE   — move_count for this run
 *
 * Grid layout:
 *   cell_pixels = 16
 *   gridWidth   = ceil(viewportWidth  / 16)
 *   gridHeight  = ceil(viewportHeight / 16)
 *   cellIndex   = cellY * gridWidth + cellX
 *   cellX       = floor(pixelX / 16)   (clamped to [0, gridWidth  - 1])
 *   cellY       = floor(pixelY / 16)   (clamped to [0, gridHeight - 1])
 *
 * Out-of-bounds pixel coordinates are silently discarded (no cell update).
 */

// ── Constants (must match lib.rs / compression.ts) ────────────────────────────

const MAGIC          = 0x48;
const FORMAT_VERSION = 0x01;
const COMP_RLE       = 0x00;
const CELL_PIXELS    = 16;
/** click u32 + move u32 = 8 bytes per cell (uncompressed). */
const BYTES_PER_CELL = 8;
/** count u16 + click u32 + move u32 = 10 bytes per RLE run. */
const BYTES_PER_RUN  = 10;

// ── Public types ──────────────────────────────────────────────────────────────

export interface Viewport {
  readonly width:  number;
  readonly height: number;
}

export interface GridEvents {
  /** [pixelX, pixelY] pairs for click events. */
  readonly clicks: ReadonlyArray<readonly [number, number]>;
  /** [pixelX, pixelY] pairs for move events. */
  readonly moves:  ReadonlyArray<readonly [number, number]>;
}

export interface GridDimensions {
  readonly gridWidth:  number;
  readonly gridHeight: number;
  readonly cellCount:  number;
}

// ── Dimension helper ──────────────────────────────────────────────────────────

/**
 * Compute the server-side grid dimensions for a given viewport.
 * Matches the formula in compression.ts validateGridDimensions().
 */
export function gridDims(viewport: Viewport): GridDimensions {
  const gridWidth  = Math.ceil(viewport.width  / CELL_PIXELS);
  const gridHeight = Math.ceil(viewport.height / CELL_PIXELS);
  return { gridWidth, gridHeight, cellCount: gridWidth * gridHeight };
}

// ── Main encoder ──────────────────────────────────────────────────────────────

/**
 * Build an RLE-compressed binary payload that the server's POST /collect
 * endpoint will accept and decompress correctly.
 *
 * @param viewport  Viewport pixel dimensions used to calculate the grid.
 * @param events    Click and move coordinates in pixel space.
 * @returns         Node.js Buffer containing the full 8-byte-header + RLE payload.
 *
 * @example
 * const buf = buildGridPayload(
 *   { width: 1280, height: 800 },
 *   { clicks: [[100, 200], [300, 400]], moves: [[50, 60]] }
 * );
 * // buf is ready to POST as application/octet-stream
 */
export function buildGridPayload(viewport: Viewport, events: GridEvents): Buffer {
  const { gridWidth, gridHeight, cellCount } = gridDims(viewport);

  const clicks = new Uint32Array(cellCount);
  const moves  = new Uint32Array(cellCount);

  // Accumulate click events into grid cells.
  for (const [px, py] of events.clicks) {
    const cx = Math.floor(px / CELL_PIXELS);
    const cy = Math.floor(py / CELL_PIXELS);
    if (cx >= 0 && cx < gridWidth && cy >= 0 && cy < gridHeight) {
      clicks[cy * gridWidth + cx]++;
    }
  }

  // Accumulate move events into grid cells.
  for (const [px, py] of events.moves) {
    const cx = Math.floor(px / CELL_PIXELS);
    const cy = Math.floor(py / CELL_PIXELS);
    if (cx >= 0 && cx < gridWidth && cy >= 0 && cy < gridHeight) {
      moves[cy * gridWidth + cx]++;
    }
  }

  // ── RLE encode ────────────────────────────────────────────────────────────

  interface Run { count: number; click: number; move: number; }
  const runs: Run[] = [];

  let i = 0;
  while (i < cellCount) {
    const c = clicks[i];
    const m = moves[i];
    let runLen = 1;
    // Extend the run while consecutive cells match and count fits u16.
    while (
      i + runLen < cellCount &&
      clicks[i + runLen] === c &&
      moves[i + runLen] === m &&
      runLen < 0xffff
    ) {
      runLen++;
    }
    runs.push({ count: runLen, click: c, move: m });
    i += runLen;
  }

  // ── Serialise ─────────────────────────────────────────────────────────────

  const origSize = cellCount * BYTES_PER_CELL;
  const out = Buffer.allocUnsafe(8 + runs.length * BYTES_PER_RUN);

  // 8-byte header
  out[0] = MAGIC;
  out[1] = FORMAT_VERSION;
  out[2] = COMP_RLE;
  out[3] = 0x00;                   // reserved
  out.writeUInt32BE(origSize, 4);  // original uncompressed size

  // RLE runs
  let off = 8;
  for (const { count, click, move } of runs) {
    out.writeUInt16BE(count, off);
    out.writeUInt32BE(click, off + 2);
    out.writeUInt32BE(move,  off + 6);
    off += BYTES_PER_RUN;
  }

  return out;
}

// ── Deterministic fixture helpers ─────────────────────────────────────────────

/**
 * Generate `count` click positions spread pseudo-randomly across the viewport.
 * The same seed always produces the same positions (deterministic for assertions).
 */
export function makeClicks(
  count: number,
  viewport: Viewport
): ReadonlyArray<readonly [number, number]> {
  return Array.from({ length: count }, (_, i) => [
    (i * 23 + 7)  % viewport.width,
    (i * 17 + 13) % viewport.height,
  ] as const);
}

/**
 * Generate `count` move positions spread pseudo-randomly across the viewport.
 */
export function makeMoves(
  count: number,
  viewport: Viewport
): ReadonlyArray<readonly [number, number]> {
  return Array.from({ length: count }, (_, i) => [
    (i * 7  + 50) % viewport.width,
    (i * 11 + 30) % viewport.height,
  ] as const);
}

/**
 * Count total click + move events recorded in a raw decompressed cell buffer.
 * Each cell is [click: u32 BE][move: u32 BE] = 8 bytes.
 */
export function countRawEvents(raw: Buffer, cellCount: number): bigint {
  let total = 0n;
  for (let i = 0; i < cellCount; i++) {
    const base = i * BYTES_PER_CELL;
    total += BigInt(raw.readUInt32BE(base));     // clicks
    total += BigInt(raw.readUInt32BE(base + 4)); // moves
  }
  return total;
}
