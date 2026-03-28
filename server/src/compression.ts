/**
 * compression.ts
 *
 * Mirrors the binary format produced by packages/engine-wasm/src/lib.rs
 * so the server can decompress and validate grid data without running Wasm.
 *
 * Binary format (8-byte header):
 *   [0]    Magic     0x48 ('H')
 *   [1]    Version   0x01
 *   [2]    Comp      0x00 = RLE | 0x01 = Zstd
 *   [3]    Reserved  0x00
 *   [4–7]  u32 BE    original (uncompressed) payload size in bytes
 *   [8…]             compressed payload
 *
 * Serialised cell layout (before compression, row-major):
 *   [click_count : u32 BE][move_count : u32 BE]  — 8 bytes per cell
 *   weighted_heat is omitted; receivers recalculate it.
 *
 * RLE record format:
 *   [count : u16 BE][click : u32 BE][move : u32 BE]  — 10 bytes per run
 */

import { decompress as zstdDecompress } from 'fzstd';

// ── Constants (must match lib.rs) ──────────────────────────────────────────────
export const MAGIC              = 0x48;
export const FORMAT_VERSION     = 1;
export const COMP_RLE           = 0;
export const COMP_ZSTD          = 1;
const HEADER_SIZE               = 8;
const SERIAL_BYTES_PER_CELL     = 8;   // click (u32) + move (u32)
const RLE_RUN_SIZE              = 10;  // count (u16) + click (u32) + move (u32)
const CELL_PIXELS               = 16;  // pixels per grid cell edge
const MAX_VIEWPORT_DIM          = 4096;

// ── Public types ───────────────────────────────────────────────────────────────

export interface GridInfo {
  gridWidth:  number;
  gridHeight: number;
  cellCount:  number;
}

// ── Header parsing ─────────────────────────────────────────────────────────────

/**
 * Parse and validate the 8-byte binary header.
 * Throws a descriptive Error on any structural problem.
 */
export function parseHeader(buf: Buffer): {
  compression: number;
  originalSize: number;
} {
  if (buf.length < HEADER_SIZE) {
    throw new Error(
      `payload too small: ${buf.length} B (minimum ${HEADER_SIZE} B for header)`
    );
  }
  if (buf[0] !== MAGIC) {
    throw new Error(
      `invalid magic byte: 0x${buf[0].toString(16).padStart(2, '0')} (expected 0x48)`
    );
  }
  if (buf[1] !== FORMAT_VERSION) {
    throw new Error(`unsupported format version: ${buf[1]} (expected ${FORMAT_VERSION})`);
  }
  const compression = buf[2];
  if (compression !== COMP_RLE && compression !== COMP_ZSTD) {
    throw new Error(`unknown compression type: ${compression}`);
  }
  // byte [3] is reserved; ignore its value
  const originalSize = buf.readUInt32BE(4);
  if (originalSize === 0) {
    throw new Error('original payload size in header is 0');
  }
  if (originalSize % SERIAL_BYTES_PER_CELL !== 0) {
    throw new Error(
      `original payload size ${originalSize} is not a multiple of ${SERIAL_BYTES_PER_CELL} ` +
      `(serial bytes per cell)`
    );
  }
  return { compression, originalSize };
}

// ── Decompression ──────────────────────────────────────────────────────────────

/**
 * Decompress a full binary blob (header + compressed payload) produced by
 * get_grid_data().  Returns the raw flat byte buffer
 * (N_cells × SERIAL_BYTES_PER_CELL bytes, click+move in big-endian u32 pairs).
 *
 * Throws on any structural or decompression error.
 */
export function decompress(blob: Buffer): Buffer {
  const { compression, originalSize } = parseHeader(blob);
  const payload = blob.subarray(HEADER_SIZE);

  if (payload.length === 0) {
    throw new Error('compressed payload is empty');
  }

  let raw: Buffer;

  if (compression === COMP_RLE) {
    raw = rleDecodeBuffer(payload, originalSize);
  } else {
    // Zstd
    try {
      const u8 = zstdDecompress(new Uint8Array(payload));
      raw = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
    } catch (err) {
      throw new Error(`Zstd decompression error: ${(err as Error).message}`);
    }
  }

  if (raw.length !== originalSize) {
    throw new Error(
      `decompressed size mismatch: got ${raw.length} B, header claims ${originalSize} B`
    );
  }

  return raw;
}

// ── RLE decoder ────────────────────────────────────────────────────────────────

function rleDecodeBuffer(rle: Buffer, expectedBytes: number): Buffer {
  if (rle.length % RLE_RUN_SIZE !== 0) {
    throw new Error(
      `RLE payload length ${rle.length} B is not a multiple of ${RLE_RUN_SIZE}`
    );
  }

  const out = Buffer.alloc(expectedBytes);
  let writeOff = 0;

  for (let i = 0; i < rle.length; i += RLE_RUN_SIZE) {
    const count = rle.readUInt16BE(i);
    if (count === 0) {
      throw new Error(`RLE record at offset ${i} has count=0`);
    }
    // cell bytes: click (4 B) + move (4 B)
    const cellSrc = i + 2;

    for (let c = 0; c < count; c++) {
      if (writeOff + SERIAL_BYTES_PER_CELL > expectedBytes) {
        throw new Error(
          `RLE decoded more bytes than expected (${expectedBytes}): overflow at run ${i / RLE_RUN_SIZE}`
        );
      }
      rle.copy(out, writeOff, cellSrc, cellSrc + SERIAL_BYTES_PER_CELL);
      writeOff += SERIAL_BYTES_PER_CELL;
    }
  }

  if (writeOff !== expectedBytes) {
    throw new Error(
      `RLE decoded ${writeOff} B, expected ${expectedBytes} B`
    );
  }

  return out;
}

// ── Grid dimension validation ──────────────────────────────────────────────────

/**
 * Given the raw (decompressed) cell buffer and the client-reported viewport
 * dimensions, validate that the buffer length matches the expected grid layout.
 *
 * Grid dimensions are ALWAYS calculated server-side:
 *   gridWidth  = Math.ceil(viewportWidth  / 16)
 *   gridHeight = Math.ceil(viewportHeight / 16)
 *
 * Clients may NOT supply gridWidth / gridHeight directly — only the raw
 * viewport pixel dimensions.
 *
 * Throws with a descriptive message if the dimensions are out of range or
 * if the buffer length does not match.
 */
export function validateGridDimensions(
  raw:            Buffer,
  viewportWidth:  number,
  viewportHeight: number
): GridInfo {
  if (
    !Number.isInteger(viewportWidth)  || viewportWidth  <= 0 ||
    !Number.isInteger(viewportHeight) || viewportHeight <= 0 ||
    viewportWidth  > MAX_VIEWPORT_DIM ||
    viewportHeight > MAX_VIEWPORT_DIM
  ) {
    throw new Error(
      `viewport dimensions out of range: ${viewportWidth}×${viewportHeight} ` +
      `(must be 1–${MAX_VIEWPORT_DIM})`
    );
  }

  const gridWidth  = Math.ceil(viewportWidth  / CELL_PIXELS);
  const gridHeight = Math.ceil(viewportHeight / CELL_PIXELS);
  const cellCount  = gridWidth * gridHeight;
  const expectedBytes = cellCount * SERIAL_BYTES_PER_CELL;

  if (raw.length !== expectedBytes) {
    throw new Error(
      `grid size mismatch: decompressed ${raw.length} B but ` +
      `viewport ${viewportWidth}×${viewportHeight} → ` +
      `${gridWidth}×${gridHeight} grid (${cellCount} cells) requires ${expectedBytes} B`
    );
  }

  return { gridWidth, gridHeight, cellCount };
}

// ── Event counting ─────────────────────────────────────────────────────────────

/**
 * Sum click_count + move_count across all cells in the raw buffer.
 * Each cell is [click: u32 BE][move: u32 BE] (8 bytes).
 */
export function countEvents(raw: Buffer, cellCount: number): bigint {
  let total = 0n;
  for (let i = 0; i < cellCount; i++) {
    const base   = i * SERIAL_BYTES_PER_CELL;
    const clicks = raw.readUInt32BE(base);
    const moves  = raw.readUInt32BE(base + 4);
    total += BigInt(clicks) + BigInt(moves);
  }
  return total;
}
