/**
 * helpers/payload.ts
 *
 * Build valid (or intentionally broken) binary payloads in the exact format
 * produced by packages/engine-wasm/src/lib.rs — without running Wasm.
 *
 * Binary header (8 bytes):
 *   [0]    0x48  magic
 *   [1]    0x01  version
 *   [2]    0x00  compression: RLE | 0x01: Zstd
 *   [3]    0x00  reserved
 *   [4–7]  u32 BE  original (uncompressed) payload size in bytes
 *
 * Serialised cell: [click: u32 BE][move: u32 BE]  — 8 bytes per cell
 * RLE run record:  [count: u16 BE][click: u32 BE][move: u32 BE]  — 10 bytes
 */

const MAGIC  = 0x48;
const VER    = 0x01;
const C_RLE  = 0x00;

/** One cell entry. */
export interface CellData { clicks: number; moves: number }

/** Build an RLE-compressed binary blob for the given cells. */
export function buildRlePayload(cells: CellData[]): Buffer {
  const rawSize = cells.length * 8; // 8 bytes per cell (click u32 + move u32)

  // ── Serialise cells to raw bytes ──────────────────────────────────────────
  const raw = Buffer.alloc(rawSize);
  cells.forEach(({ clicks, moves }, i) => {
    raw.writeUInt32BE(clicks, i * 8);
    raw.writeUInt32BE(moves,  i * 8 + 4);
  });

  // ── RLE encode ─────────────────────────────────────────────────────────────
  const runs: Buffer[] = [];
  let runStart = 0;
  let runLen   = 1;

  const flushRun = (idx: number) => {
    const rec = Buffer.alloc(10);
    rec.writeUInt16BE(runLen, 0);
    raw.copy(rec, 2, runStart * 8, runStart * 8 + 8);
    runs.push(rec);
    runStart = idx;
    runLen   = 1;
  };

  for (let i = 1; i < cells.length; i++) {
    const prev = raw.subarray((i - 1) * 8, i * 8);
    const curr = raw.subarray(i * 8, (i + 1) * 8);
    if (curr.equals(prev) && runLen < 65535) {
      runLen++;
    } else {
      flushRun(i);
    }
  }
  if (cells.length > 0) flushRun(cells.length); // flush last run

  const rlePayload = Buffer.concat(runs);

  // ── Build header + payload ─────────────────────────────────────────────────
  const header = Buffer.alloc(8);
  header[0] = MAGIC;
  header[1] = VER;
  header[2] = C_RLE;
  header[3] = 0x00; // reserved
  header.writeUInt32BE(rawSize, 4);

  return Buffer.concat([header, rlePayload]);
}

/**
 * Build a minimal valid payload for a viewport of the given pixel size.
 * All cells are zero (no clicks / moves recorded).
 */
export function buildZeroPayload(
  viewportWidth:  number,
  viewportHeight: number
): Buffer {
  const gridWidth  = Math.ceil(viewportWidth  / 16);
  const gridHeight = Math.ceil(viewportHeight / 16);
  const cellCount  = gridWidth * gridHeight;
  const cells: CellData[] = Array.from({ length: cellCount }, () => ({
    clicks: 0,
    moves:  0,
  }));
  return buildRlePayload(cells);
}

/** Build a payload with intentionally wrong magic byte. */
export function buildBadMagicPayload(cells: CellData[]): Buffer {
  const buf = buildRlePayload(cells);
  buf[0] = 0x00; // corrupt magic
  return buf;
}

/** Return a buffer that is too short to contain a valid header. */
export function buildTruncatedPayload(): Buffer {
  return Buffer.from([0x48, 0x01, 0x00]); // only 3 bytes
}

/** Build a valid-looking header but with garbage compressed data. */
export function buildGarbagePayload(viewportWidth: number, viewportHeight: number): Buffer {
  const gridWidth  = Math.ceil(viewportWidth  / 16);
  const gridHeight = Math.ceil(viewportHeight / 16);
  const cellCount  = gridWidth * gridHeight;
  const rawSize    = cellCount * 8;

  const header = Buffer.alloc(8);
  header[0] = MAGIC;
  header[1] = VER;
  header[2] = C_RLE;
  header[3] = 0x00;
  header.writeUInt32BE(rawSize, 4);

  // garbage: random bytes that are not valid RLE records
  const garbage = Buffer.from([0xDE, 0xAD, 0xBE, 0xEF, 0xCA, 0xFE]);
  return Buffer.concat([header, garbage]);
}
