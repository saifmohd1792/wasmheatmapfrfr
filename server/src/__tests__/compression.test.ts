/**
 * Unit tests for src/compression.ts
 *
 * Verifies header parsing, RLE decompression, grid validation, and event
 * counting — all against hand-crafted binary payloads without running Wasm.
 */

import {
  parseHeader,
  decompress,
  validateGridDimensions,
  countEvents,
  MAGIC,
  FORMAT_VERSION,
  COMP_RLE,
  COMP_ZSTD,
} from '../compression';

import {
  buildRlePayload,
  buildZeroPayload,
  buildBadMagicPayload,
  buildTruncatedPayload,
  buildGarbagePayload,
  CellData,
} from './helpers/payload';

// ── parseHeader ───────────────────────────────────────────────────────────────

describe('parseHeader', () => {
  test('accepts a well-formed RLE header', () => {
    const buf = buildZeroPayload(16, 16); // 1×1 grid
    const { compression, originalSize } = parseHeader(buf);
    expect(compression).toBe(COMP_RLE);
    expect(originalSize).toBe(8); // 1 cell × 8 bytes
  });

  test('throws on payload shorter than 8 bytes', () => {
    expect(() => parseHeader(buildTruncatedPayload())).toThrow(/too small/);
  });

  test('throws on wrong magic byte', () => {
    const buf = buildBadMagicPayload([{ clicks: 0, moves: 0 }]);
    expect(() => parseHeader(buf)).toThrow(/magic/i);
  });

  test('throws on wrong version', () => {
    const buf = buildZeroPayload(16, 16);
    buf[1] = 0x02; // unsupported version
    expect(() => parseHeader(buf)).toThrow(/version/i);
  });

  test('throws on unknown compression type', () => {
    const buf = buildZeroPayload(16, 16);
    buf[2] = 0x05;
    expect(() => parseHeader(buf)).toThrow(/compression/i);
  });

  test('throws when originalSize is not a multiple of 8', () => {
    const buf = buildZeroPayload(16, 16);
    buf.writeUInt32BE(7, 4); // 7 is not a multiple of 8
    expect(() => parseHeader(buf)).toThrow(/multiple/i);
  });

  test('accepts a Zstd compression flag without error', () => {
    const buf = buildZeroPayload(16, 16);
    buf[2] = COMP_ZSTD;
    const { compression } = parseHeader(buf);
    expect(compression).toBe(COMP_ZSTD);
  });
});

// ── decompress ────────────────────────────────────────────────────────────────

describe('decompress', () => {
  test('round-trips a single zero cell', () => {
    const blob = buildRlePayload([{ clicks: 0, moves: 0 }]);
    const raw  = decompress(blob);
    expect(raw.length).toBe(8);
    expect(raw.readUInt32BE(0)).toBe(0); // clicks
    expect(raw.readUInt32BE(4)).toBe(0); // moves
  });

  test('round-trips multiple cells with varying values', () => {
    const cells: CellData[] = [
      { clicks: 5,  moves: 10 },
      { clicks: 0,  moves: 0  },
      { clicks: 99, moves: 1  },
    ];
    const blob = buildRlePayload(cells);
    const raw  = decompress(blob);

    expect(raw.length).toBe(cells.length * 8);
    cells.forEach(({ clicks, moves }, i) => {
      expect(raw.readUInt32BE(i * 8)).toBe(clicks);
      expect(raw.readUInt32BE(i * 8 + 4)).toBe(moves);
    });
  });

  test('handles a 256-cell grid (16×16 viewport rounded up)', () => {
    const cells: CellData[] = Array.from({ length: 256 }, (_, i) => ({
      clicks: i % 10,
      moves:  i % 3,
    }));
    const blob = buildRlePayload(cells);
    const raw  = decompress(blob);
    expect(raw.length).toBe(256 * 8);
  });

  test('throws on garbage compressed payload', () => {
    const blob = buildGarbagePayload(16, 16);
    expect(() => decompress(blob)).toThrow(/RLE/i);
  });

  test('throws on bad magic byte', () => {
    const blob = buildBadMagicPayload([{ clicks: 1, moves: 2 }]);
    expect(() => decompress(blob)).toThrow(/magic/i);
  });

  test('throws when decompressed size does not match header', () => {
    const blob = buildRlePayload([{ clicks: 0, moves: 0 }]);
    // Claim a larger original size than what the RLE actually produces.
    blob.writeUInt32BE(16, 4); // claim 16 bytes, but only 8 will decode
    expect(() => decompress(blob)).toThrow(/mismatch/i);
  });
});

// ── validateGridDimensions ────────────────────────────────────────────────────

describe('validateGridDimensions', () => {
  test('passes for exact 1-cell grid (16×16 viewport)', () => {
    const raw = Buffer.alloc(8); // 1 cell
    const info = validateGridDimensions(raw, 16, 16);
    expect(info).toEqual({ gridWidth: 1, gridHeight: 1, cellCount: 1 });
  });

  test('calculates grid dims with ceil for non-multiple viewport', () => {
    // viewport 17×17 → ceil(17/16)=2 → 2×2 = 4 cells
    const raw = Buffer.alloc(4 * 8);
    const info = validateGridDimensions(raw, 17, 17);
    expect(info).toEqual({ gridWidth: 2, gridHeight: 2, cellCount: 4 });
  });

  test('passes for a large 4096×4096 viewport', () => {
    const gw   = 256; // 4096 / 16
    const gh   = 256;
    const raw  = Buffer.alloc(gw * gh * 8);
    const info = validateGridDimensions(raw, 4096, 4096);
    expect(info.cellCount).toBe(gw * gh);
  });

  test('throws when raw buffer is too small', () => {
    const raw = Buffer.alloc(4); // only 4 bytes — needs 8
    expect(() => validateGridDimensions(raw, 16, 16)).toThrow(/mismatch/i);
  });

  test('throws when raw buffer is too large', () => {
    const raw = Buffer.alloc(16); // 16 bytes for a 1-cell grid
    expect(() => validateGridDimensions(raw, 16, 16)).toThrow(/mismatch/i);
  });

  test('throws on zero viewport dimension', () => {
    const raw = Buffer.alloc(8);
    expect(() => validateGridDimensions(raw, 0, 16)).toThrow(/out of range/i);
  });

  test('throws when viewport dimension exceeds 4096', () => {
    const raw = Buffer.alloc(8);
    expect(() => validateGridDimensions(raw, 4097, 16)).toThrow(/out of range/i);
  });
});

// ── countEvents ───────────────────────────────────────────────────────────────

describe('countEvents', () => {
  test('returns 0 for all-zero grid', () => {
    const raw = Buffer.alloc(3 * 8);
    expect(countEvents(raw, 3)).toBe(0n);
  });

  test('sums clicks and moves across cells', () => {
    const cells: CellData[] = [
      { clicks: 5, moves: 3 },
      { clicks: 2, moves: 1 },
    ];
    const blob = buildRlePayload(cells);
    const raw  = decompress(blob);
    // 5+3 + 2+1 = 11
    expect(countEvents(raw, 2)).toBe(11n);
  });

  test('handles large u32 values without overflow', () => {
    const cells: CellData[] = [{ clicks: 0xffffffff, moves: 0xffffffff }];
    const blob = buildRlePayload(cells);
    const raw  = decompress(blob);
    expect(countEvents(raw, 1)).toBe(BigInt(0xffffffff) * 2n);
  });
});
