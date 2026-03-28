/**
 * Tests for renderHeatmapOverlay and heatToColor
 *
 * Canvas API is unavailable in jsdom — we install a manual mock on
 * HTMLCanvasElement.prototype.getContext before each test and capture
 * the ImageData written by putImageData so pixel values can be asserted.
 */

import {
  CELL_SIZE,
  OVERLAY_ALPHA,
  heatToColor,
  renderHeatmapOverlay,
  debounce,
  canvasToBlob,
  fetchHeatmapStats,
  buildMetadata,
  prepareReportData,
  _clearStatsCache,
  DEFAULT_STATS_MAX_AGE_MS,
  sanitizeFilename,
  generateDocxFilename,
  callWasmGenerateDocx,
  triggerBrowserDownload,
  triggerDocxDownload,
  DOCX_MIME_TYPE,
  REVOKE_DELAY_MS,
  type HeatmapStats,
  type WasmModule,
  type ReportMetadata,
  type PrepareReportConfig,
} from '../app._index';

// ── Canvas mock helpers ───────────────────────────────────────────────────────

interface MockCtx {
  _imageData: Uint8ClampedArray;
  createImageData: jest.Mock;
  putImageData:    jest.Mock;
  getImageData:    jest.Mock;
}

/**
 * Build a fake HTMLCanvasElement attached to document.body so that
 * canvas.isConnected === true.  getContext('2d') returns a mock ctx
 * whose createImageData writes into a shared Uint8ClampedArray that
 * tests can inspect after putImageData is called.
 */
function makeCanvas(width: number, height: number): {
  canvas: HTMLCanvasElement;
  ctx:    MockCtx;
} {
  const canvas = document.createElement('canvas');
  canvas.width  = width;
  canvas.height = height;
  document.body.appendChild(canvas); // makes isConnected === true

  const pixels = new Uint8ClampedArray(width * height * 4);

  const ctx: MockCtx = {
    _imageData: pixels,

    createImageData: jest.fn((w: number, h: number) => ({
      data:   new Uint8ClampedArray(w * h * 4),
      width:  w,
      height: h,
    })),

    putImageData: jest.fn((imgData: ImageData) => {
      // Copy rendered pixels into the inspectable buffer.
      pixels.set(imgData.data);
    }),

    getImageData: jest.fn(() => ({
      data:   pixels,
      width,
      height,
    })),
  };

  jest.spyOn(canvas, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);

  return { canvas, ctx };
}

/** Read the RGBA quad at (x, y) from a mock canvas's pixel buffer. */
function pixelAt(
  ctx: MockCtx,
  canvasWidth: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const i = (y * canvasWidth + x) * 4;
  return [
    ctx._imageData[i],
    ctx._imageData[i + 1],
    ctx._imageData[i + 2],
    ctx._imageData[i + 3],
  ];
}

/** Read the pixel at the centre of a given grid cell. */
function cellPixel(
  ctx: MockCtx,
  canvasWidth: number,
  col: number,
  row: number,
): [number, number, number, number] {
  const x = col * CELL_SIZE + Math.floor(CELL_SIZE / 2);
  const y = row * CELL_SIZE + Math.floor(CELL_SIZE / 2);
  return pixelAt(ctx, canvasWidth, x, y);
}

// Tolerance for floating-point rounding in gradient calculations.
const GRAD_TOL = 2;

function near(actual: number, expected: number, tol = GRAD_TOL): boolean {
  return Math.abs(actual - expected) <= tol;
}

// ── Teardown ──────────────────────────────────────────────────────────────────

afterEach(() => {
  // Remove all canvases added during a test.
  document.body.innerHTML = '';
  jest.restoreAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────
// heatToColor — pure unit tests
// ─────────────────────────────────────────────────────────────────────────────

describe('heatToColor', () => {
  test('value 0 → pure blue (0, 0, 255)', () => {
    expect(heatToColor(0)).toEqual([0, 0, 255]);
  });

  test('value 127 → pure green (0, 255, 0)', () => {
    const [r, g, b] = heatToColor(127);
    expect(r).toBe(0);
    expect(near(g, 255)).toBe(true);
    expect(near(b, 0)).toBe(true);
  });

  test('value 255 → pure red (255, 0, 0)', () => {
    const [r, g, b] = heatToColor(255);
    expect(near(r, 255)).toBe(true);
    expect(near(g, 0)).toBe(true);
    expect(b).toBe(0);
  });

  test('midpoint of blue→green segment (value 63) is interpolated', () => {
    const [r, g, b] = heatToColor(63);
    expect(r).toBe(0);
    // g should be ~126 (half-way from 0 to 255)
    expect(near(g, 127, 3)).toBe(true);
    // b should be ~129 (half-way from 255 to 0)
    expect(near(b, 128, 3)).toBe(true);
  });

  test('midpoint of green→red segment (value 191) is interpolated', () => {
    const [r, g, b] = heatToColor(191);
    expect(near(r, 127, 3)).toBe(true);
    expect(near(g, 128, 3)).toBe(true);
    expect(b).toBe(0);
  });

  test('value below 0 is clamped to blue', () => {
    expect(heatToColor(-99)).toEqual([0, 0, 255]);
  });

  test('value above 255 is clamped to red', () => {
    const [r, g, b] = heatToColor(9999);
    expect(near(r, 255)).toBe(true);
    expect(near(g, 0)).toBe(true);
    expect(b).toBe(0);
  });

  test('gradient is smooth (no step between adjacent values)', () => {
    for (let v = 1; v < 255; v++) {
      const [r0, g0, b0] = heatToColor(v - 1);
      const [r1, g1, b1] = heatToColor(v);
      const delta = Math.abs(r1 - r0) + Math.abs(g1 - g0) + Math.abs(b1 - b0);
      // Maximum jump between adjacent steps should be small (≤4 per channel × 3).
      expect(delta).toBeLessThanOrEqual(12);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// renderHeatmapOverlay — validation / error cases
// ─────────────────────────────────────────────────────────────────────────────

describe('renderHeatmapOverlay — validation', () => {
  test('throws when canvas is not in the DOM', () => {
    const canvas = document.createElement('canvas');
    canvas.width  = 64;
    canvas.height = 64;
    // NOT appended to document.body → isConnected === false
    const grid = new Uint32Array(4 * 4);
    expect(() => renderHeatmapOverlay(canvas, grid)).toThrow(/canvas:.*DOM/i);
  });

  test('throws when getContext returns null', () => {
    const canvas = document.createElement('canvas');
    canvas.width  = 64;
    canvas.height = 64;
    document.body.appendChild(canvas);
    jest.spyOn(canvas, 'getContext').mockReturnValue(null);

    const grid = new Uint32Array(4 * 4);
    expect(() => renderHeatmapOverlay(canvas, grid)).toThrow(/canvas:.*context/i);
  });

  test('throws when getContext throws', () => {
    const canvas = document.createElement('canvas');
    canvas.width  = 64;
    canvas.height = 64;
    document.body.appendChild(canvas);
    jest.spyOn(canvas, 'getContext').mockImplementation(() => {
      throw new Error('WebGL conflict');
    });

    const grid = new Uint32Array(4 * 4);
    expect(() => renderHeatmapOverlay(canvas, grid)).toThrow(/canvas:.*threw/i);
  });

  test('size mismatch (too short): logs warning, zero-pads, renders without throw', () => {
    const W = 64, H = 64; // → 4×4 = 16 cells
    const { canvas } = makeCanvas(W, H);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    // Provide only 8 cells instead of 16
    const grid = new Uint32Array(8).fill(128);
    expect(() => renderHeatmapOverlay(canvas, grid)).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('mismatch'));
  });

  test('size mismatch (too long): logs warning, truncates, renders without throw', () => {
    const W = 64, H = 64; // → 16 cells
    const { canvas } = makeCanvas(W, H);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const grid = new Uint32Array(32).fill(200);
    expect(() => renderHeatmapOverlay(canvas, grid)).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('mismatch'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// renderHeatmapOverlay — pixel colour correctness
// ─────────────────────────────────────────────────────────────────────────────

describe('renderHeatmapOverlay — pixel correctness', () => {
  /**
   * Canvas is 2×2 cells → width=32, height=32.
   * Fills with a uniform value, then checks every cell's centre pixel.
   */
  function renderUniform(heatValue: number) {
    const W = CELL_SIZE * 2, H = CELL_SIZE * 2; // 2×2 grid
    const { canvas, ctx } = makeCanvas(W, H);
    const grid = new Uint32Array(4).fill(heatValue);
    renderHeatmapOverlay(canvas, grid);
    return { ctx, W };
  }

  test('empty grid (all zeros) → all cells blue', () => {
    const { ctx, W } = renderUniform(0);
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 2; col++) {
        const [r, g, b, a] = cellPixel(ctx, W, col, row);
        expect(r).toBe(0);
        expect(g).toBe(0);
        expect(b).toBe(255);
        expect(a).toBe(OVERLAY_ALPHA);
      }
    }
  });

  test('uniform heat 255 → all cells red', () => {
    const { ctx, W } = renderUniform(255);
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 2; col++) {
        const [r, g, b, a] = cellPixel(ctx, W, col, row);
        expect(near(r, 255)).toBe(true);
        expect(near(g, 0)).toBe(true);
        expect(b).toBe(0);
        expect(a).toBe(OVERLAY_ALPHA);
      }
    }
  });

  test('uniform heat 127 → all cells green', () => {
    const { ctx, W } = renderUniform(127);
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 2; col++) {
        const [r, g, b, a] = cellPixel(ctx, W, col, row);
        expect(r).toBe(0);
        expect(near(g, 255)).toBe(true);
        expect(near(b, 0)).toBe(true);
        expect(a).toBe(OVERLAY_ALPHA);
      }
    }
  });

  test('alpha channel is always OVERLAY_ALPHA (40%)', () => {
    for (const v of [0, 63, 127, 191, 255]) {
      const { ctx, W } = renderUniform(v);
      const [, , , a] = cellPixel(ctx, W, 0, 0);
      expect(a).toBe(OVERLAY_ALPHA);
    }
  });

  test('cell fill is uniform (all pixels in a cell share the same colour)', () => {
    const W = CELL_SIZE * 2, H = CELL_SIZE * 2;
    const { canvas, ctx } = makeCanvas(W, H);
    const grid = new Uint32Array(4).fill(200);
    renderHeatmapOverlay(canvas, grid);

    // Compare every pixel in cell (0,0) to the first pixel of that cell.
    const [r0, g0, b0, a0] = pixelAt(ctx, W, 0, 0);
    for (let dy = 0; dy < CELL_SIZE; dy++) {
      for (let dx = 0; dx < CELL_SIZE; dx++) {
        const [r, g, b, a] = pixelAt(ctx, W, dx, dy);
        expect(r).toBe(r0);
        expect(g).toBe(g0);
        expect(b).toBe(b0);
        expect(a).toBe(a0);
      }
    }
  });

  test('different cells carry different heat colours', () => {
    const W = CELL_SIZE * 2, H = CELL_SIZE;  // 2 columns, 1 row
    const { canvas, ctx } = makeCanvas(W, H);
    const grid = new Uint32Array([0, 255]);   // cold | hot
    renderHeatmapOverlay(canvas, grid);

    const coldPx = cellPixel(ctx, W, 0, 0);
    const hotPx  = cellPixel(ctx, W, 1, 0);

    // Cold cell must be blue-dominant.
    expect(coldPx[2]).toBeGreaterThan(coldPx[0]); // b > r
    // Hot cell must be red-dominant.
    expect(hotPx[0]).toBeGreaterThan(hotPx[2]);   // r > b
  });

  test('u32 values > 255 are clamped to red (not wrap-around)', () => {
    const W = CELL_SIZE, H = CELL_SIZE; // 1×1 grid
    const { canvas, ctx } = makeCanvas(W, H);
    const grid = new Uint32Array([0xFFFF]); // 65535
    renderHeatmapOverlay(canvas, grid);

    const [r, , b] = cellPixel(ctx, W, 0, 0);
    expect(near(r, 255)).toBe(true);
    expect(b).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// renderHeatmapOverlay — canvas API usage
// ─────────────────────────────────────────────────────────────────────────────

describe('renderHeatmapOverlay — canvas API contract', () => {
  test('putImageData is called exactly once per render', () => {
    const W = CELL_SIZE * 3, H = CELL_SIZE * 3;
    const { canvas, ctx } = makeCanvas(W, H);
    const grid = new Uint32Array(9).fill(128);
    renderHeatmapOverlay(canvas, grid);
    expect(ctx.putImageData).toHaveBeenCalledTimes(1);
  });

  test('createImageData is called with full canvas dimensions', () => {
    const W = CELL_SIZE * 5, H = CELL_SIZE * 4;
    const { canvas, ctx } = makeCanvas(W, H);
    const grid = new Uint32Array(20).fill(0);
    renderHeatmapOverlay(canvas, grid);
    expect(ctx.createImageData).toHaveBeenCalledWith(W, H);
  });

  test('consecutive renders with identical data still call putImageData', () => {
    const W = CELL_SIZE * 2, H = CELL_SIZE * 2;
    const { canvas, ctx } = makeCanvas(W, H);
    const grid = new Uint32Array(4).fill(100);
    renderHeatmapOverlay(canvas, grid);
    renderHeatmapOverlay(canvas, grid);
    // putImageData should be called on every render (snapshot logic only skips
    // pixel *writes inside the buffer*, not the final putImageData call).
    expect(ctx.putImageData).toHaveBeenCalledTimes(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// renderHeatmapOverlay — performance
// ─────────────────────────────────────────────────────────────────────────────

describe('renderHeatmapOverlay — performance', () => {
  test('1920×1080 grid renders in < 50 ms', () => {
    const W = 1920, H = 1080;
    const { canvas, ctx } = makeCanvas(W, H);

    // createImageData returns a real buffer so pixel writes exercise real code.
    ctx.createImageData.mockImplementation((w: number, h: number) => ({
      data:   new Uint8ClampedArray(w * h * 4),
      width:  w,
      height: h,
    }));

    const gridCols = Math.floor(W / CELL_SIZE); // 120
    const gridRows = Math.floor(H / CELL_SIZE); // 67
    const grid = new Uint32Array(gridCols * gridRows);
    // Gradient data: cycle through 0-255 values.
    for (let i = 0; i < grid.length; i++) grid[i] = i % 256;

    const start = performance.now();
    renderHeatmapOverlay(canvas, grid);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(50);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// debounce
// ─────────────────────────────────────────────────────────────────────────────

describe('debounce', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('executes after delay', () => {
    const fn = jest.fn();
    const dFn = debounce(fn, 50);
    dFn();
    expect(fn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(50);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test('coalesces rapid calls — only last wins', () => {
    const fn = jest.fn();
    const dFn = debounce(fn, 100);
    dFn('a');
    dFn('b');
    dFn('c');
    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('c');
  });

  test('cancel() prevents pending execution', () => {
    const fn = jest.fn();
    const dFn = debounce(fn, 100);
    dFn();
    dFn.cancel();
    jest.advanceTimersByTime(200);
    expect(fn).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Shared test fixtures
// ─────────────────────────────────────────────────────────────────────────────

/** PNG magic bytes: \x89PNG\r\n\x1a\n */
const PNG_MAGIC_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Minimal valid PNG blob (magic + zero padding). */
function makePngBlob(): Blob {
  const data = new Uint8Array(PNG_MAGIC_BYTES.length + 16).fill(0);
  data.set(PNG_MAGIC_BYTES);
  return new Blob([data], { type: 'image/png' });
}

/** Wire-format stats body that passes validateHeatmapStats. */
const VALID_STATS_WIRE = {
  total_clicks:        120,
  total_moves:         480,
  max_heat_value:      200,
  average_heat:        42.5,
  top_regions:         [
    {
      grid_row:          2,
      grid_col:          5,
      heat_value:        180,
      click_count:       60,
      estimated_element: 'Product Cards',
    },
  ],
  scroll_depth_avg:    65.0,
  session_count:       8,
  timestamp_generated: '2026-03-28T12:00:00.000Z',
};

/** Parsed (camelCase) equivalent of VALID_STATS_WIRE. */
const VALID_STATS_PARSED: HeatmapStats = {
  totalClicks:        120,
  totalMoves:         480,
  maxHeatValue:       200,
  averageHeat:        42.5,
  topRegions:         [
    {
      gridRow:          2,
      gridCol:          5,
      heatValue:        180,
      clickCount:       60,
      estimatedElement: 'Product Cards',
    },
  ],
  scrollDepthAvg:     65.0,
  sessionCount:       8,
  timestampGenerated: '2026-03-28T12:00:00.000Z',
};

/** Build a fetch Response stub that resolves to json body with given status. */
function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Canvas element attached to document.body (isConnected === true). */
function attachedCanvas(w = 64, h = 64): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width  = w;
  c.height = h;
  document.body.appendChild(c);
  return c;
}

// ─────────────────────────────────────────────────────────────────────────────
// canvasToBlob
// ─────────────────────────────────────────────────────────────────────────────

describe('canvasToBlob', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    jest.restoreAllMocks();
  });

  test('resolves with Uint8Array starting with PNG magic bytes', async () => {
    const canvas = attachedCanvas();
    canvas.toBlob = jest.fn((cb: BlobCallback) => cb(makePngBlob()));

    const result = await canvasToBlob(canvas);

    expect(result).toBeInstanceOf(Uint8Array);
    expect(Array.from(result.subarray(0, 8))).toEqual(Array.from(PNG_MAGIC_BYTES));
  });

  test('uses image/png mime type with quality 1.0', async () => {
    const canvas   = attachedCanvas();
    const toBlobFn = jest.fn((cb: BlobCallback, _type: string, _quality: number) => cb(makePngBlob()));
    canvas.toBlob  = toBlobFn;

    await canvasToBlob(canvas);

    expect(toBlobFn).toHaveBeenCalledWith(expect.any(Function), 'image/png', 1.0);
  });

  test('rejects when toBlob callback receives null', async () => {
    const canvas  = attachedCanvas();
    canvas.toBlob = jest.fn((cb: BlobCallback) => cb(null));

    await expect(canvasToBlob(canvas)).rejects.toThrow(/canvasToBlob.*null/i);
  });

  test('rejects when toBlob throws synchronously', async () => {
    const canvas  = attachedCanvas();
    canvas.toBlob = jest.fn(() => { throw new Error('SecurityError'); });

    await expect(canvasToBlob(canvas)).rejects.toThrow(/canvasToBlob.*threw/i);
  });

  test('rejects when blob.arrayBuffer() rejects', async () => {
    const canvas     = attachedCanvas();
    const faultyBlob = {
      arrayBuffer: () => Promise.reject(new Error('OOM')),
    } as unknown as Blob;
    canvas.toBlob = jest.fn((cb: BlobCallback) => cb(faultyBlob));

    await expect(canvasToBlob(canvas)).rejects.toThrow(/canvasToBlob/i);
  });

  test('rejects when blob bytes do not start with PNG magic', async () => {
    const canvas   = attachedCanvas();
    const nonPng   = new Blob([new Uint8Array(32).fill(0xff)], { type: 'image/png' });
    canvas.toBlob  = jest.fn((cb: BlobCallback) => cb(nonPng));

    await expect(canvasToBlob(canvas)).rejects.toThrow(/not a valid PNG/i);
  });

  test('rejects with < 8 byte blob (too short for magic)', async () => {
    const canvas  = attachedCanvas();
    const tinyBlob = new Blob([new Uint8Array(4)], { type: 'image/png' });
    canvas.toBlob  = jest.fn((cb: BlobCallback) => cb(tinyBlob));

    await expect(canvasToBlob(canvas)).rejects.toThrow(/not a valid PNG/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// fetchHeatmapStats
// ─────────────────────────────────────────────────────────────────────────────

describe('fetchHeatmapStats', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    _clearStatsCache();
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    _clearStatsCache();
  });

  test('parses and returns valid stats on HTTP 200', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));

    const stats = await fetchHeatmapStats('store-1');

    expect(stats).toEqual(VALID_STATS_PARSED);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/heatmap/store-1/stats',
      expect.objectContaining({}),
    );
  });

  test('URL-encodes storeId in endpoint path', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));

    await fetchHeatmapStats('my store/2');

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/heatmap/my%20store%2F2/stats',
      expect.anything(),
    );
  });

  test('rejects on HTTP 404', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse({ error: 'not found' }, 404));

    await expect(fetchHeatmapStats('missing-store')).rejects.toThrow(/HTTP 404/);
  });

  test('rejects on HTTP 500', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse({ error: 'server error' }, 500));

    await expect(fetchHeatmapStats('store-err')).rejects.toThrow(/HTTP 500/);
  });

  test('rejects on network failure', async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await expect(fetchHeatmapStats('store-net')).rejects.toThrow(/Failed to fetch/);
  });

  test('rejects when response body fails schema validation', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse({ unexpected: true }));

    await expect(fetchHeatmapStats('store-bad')).rejects.toThrow(/stats validation/i);
  });

  test('rejects when top_regions is not an array', async () => {
    fetchSpy.mockResolvedValueOnce(
      makeJsonResponse({ ...VALID_STATS_WIRE, top_regions: 'oops' }),
    );
    await expect(fetchHeatmapStats('store-tr')).rejects.toThrow(/top_regions.*array/i);
  });

  test('returns cached result within maxAgeMs without re-fetching', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));

    await fetchHeatmapStats('store-cache');
    await fetchHeatmapStats('store-cache');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('re-fetches when cache has expired', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));

    // First fetch: populate cache.
    await fetchHeatmapStats('store-stale', 0); // maxAgeMs=0 → always stale
    // Second fetch: cache immediately expired.
    await fetchHeatmapStats('store-stale', 0);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('DEFAULT_STATS_MAX_AGE_MS is 60 000 ms', () => {
    expect(DEFAULT_STATS_MAX_AGE_MS).toBe(60_000);
  });

  test('concurrent calls for same storeId issue only one HTTP request', async () => {
    let resolveFetch!: (r: Response) => void;
    const pendingFetch = new Promise<Response>((res) => { resolveFetch = res; });
    fetchSpy.mockReturnValueOnce(pendingFetch);

    // Fire two concurrent requests before the first resolves.
    const p1 = fetchHeatmapStats('store-concurrent');
    const p2 = fetchHeatmapStats('store-concurrent');

    // Unblock the single underlying fetch.
    resolveFetch(makeJsonResponse(VALID_STATS_WIRE));
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(r1).toEqual(r2);
    expect(r1).toEqual(VALID_STATS_PARSED);
  });

  test('independent stores each issue their own request', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));

    await Promise.all([
      fetchHeatmapStats('store-a'),
      fetchHeatmapStats('store-b'),
    ]);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('forwards AbortSignal to fetch', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));

    const ctrl = new AbortController();
    await fetchHeatmapStats('store-signal', undefined, ctrl.signal);

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal: ctrl.signal }),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// buildMetadata
// ─────────────────────────────────────────────────────────────────────────────

describe('buildMetadata', () => {
  const BASE = { storeId: 'test-store' };
  const FIXED_START = new Date('2026-01-01T00:00:00.000Z');
  const FIXED_END   = new Date('2026-03-28T00:00:00.000Z');

  test('uses provided storeName', () => {
    const meta = buildMetadata({ ...BASE, storeName: 'My Shop' });
    expect(meta.storeName).toBe('My Shop');
  });

  test('defaults storeName to "Untitled Store" when omitted', () => {
    const meta = buildMetadata(BASE);
    expect(meta.storeName).toBe('Untitled Store');
  });

  test('uses provided dateRange', () => {
    const meta = buildMetadata({ ...BASE, dateRange: { start: FIXED_START, end: FIXED_END } });
    expect(meta.dateRange.start).toEqual(FIXED_START);
    expect(meta.dateRange.end).toEqual(FIXED_END);
  });

  test('defaults dateRange to last 30 days ending now', () => {
    const before = Date.now();
    const meta   = buildMetadata(BASE);
    const after  = Date.now();

    const diffMs = meta.dateRange.end.getTime() - meta.dateRange.start.getTime();
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1_000;

    expect(diffMs).toBeCloseTo(thirtyDaysMs, -3); // within 1 second
    expect(meta.dateRange.end.getTime()).toBeGreaterThanOrEqual(before);
    expect(meta.dateRange.end.getTime()).toBeLessThanOrEqual(after);
  });

  test('uses provided reportTitle', () => {
    const meta = buildMetadata({ ...BASE, reportTitle: 'Custom Title' });
    expect(meta.reportTitle).toBe('Custom Title');
  });

  test('auto-generates reportTitle containing "Heatmap Report"', () => {
    const meta = buildMetadata({
      ...BASE,
      dateRange: { start: FIXED_START, end: FIXED_END },
    });
    expect(meta.reportTitle).toMatch(/Heatmap Report/i);
  });

  test('auto-generated title contains date range string', () => {
    const meta = buildMetadata({
      ...BASE,
      dateRange: { start: FIXED_START, end: FIXED_END },
    });
    // Should contain year portions of both dates.
    expect(meta.reportTitle).toContain('2026');
  });

  test('preserves provided gridConfig', () => {
    const gc = { cols: 80, rows: 50, cellSize: 16 };
    const meta = buildMetadata({ ...BASE, gridConfig: gc });
    expect(meta.gridConfig).toEqual(gc);
  });

  test('defaults gridConfig to zero dimensions with CELL_SIZE', () => {
    const meta = buildMetadata(BASE);
    expect(meta.gridConfig.cellSize).toBe(CELL_SIZE);
    expect(meta.gridConfig.cols).toBe(0);
    expect(meta.gridConfig.rows).toBe(0);
  });

  test('preserves storeId on the returned metadata', () => {
    const meta = buildMetadata({ storeId: 'my-shop-id' });
    expect(meta.storeId).toBe('my-shop-id');
  });

  test('throws when dateRange.start === dateRange.end', () => {
    const same = new Date('2026-03-01T00:00:00.000Z');
    expect(() =>
      buildMetadata({ ...BASE, dateRange: { start: same, end: same } }),
    ).toThrow(/metadata.*date range/i);
  });

  test('throws when dateRange.start > dateRange.end', () => {
    expect(() =>
      buildMetadata({
        ...BASE,
        dateRange: { start: FIXED_END, end: FIXED_START }, // reversed
      }),
    ).toThrow(/metadata.*date range/i);
  });

  test('returned object has all required fields', () => {
    const meta = buildMetadata(BASE);
    expect(meta).toHaveProperty('storeName');
    expect(meta).toHaveProperty('reportTitle');
    expect(meta).toHaveProperty('dateRange');
    expect(meta).toHaveProperty('storeId');
    expect(meta).toHaveProperty('gridConfig');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// prepareReportData
// ─────────────────────────────────────────────────────────────────────────────

describe('prepareReportData', () => {
  let fetchSpy: jest.SpyInstance;

  /** Attach a canvas with a valid toBlob mock that returns a PNG blob. */
  function makeReadyCanvas(): HTMLCanvasElement {
    const canvas  = attachedCanvas(320, 240);
    canvas.toBlob = jest.fn((cb: BlobCallback) => cb(makePngBlob()));
    return canvas;
  }

  const CONFIG: PrepareReportConfig = {
    storeId:   'store-report',
    storeName: 'Test Shop',
    dateRange: {
      start: new Date('2026-01-01T00:00:00.000Z'),
      end:   new Date('2026-03-28T00:00:00.000Z'),
    },
  };

  beforeEach(() => {
    _clearStatsCache();
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    document.body.innerHTML = '';
    jest.restoreAllMocks();
    _clearStatsCache();
  });

  // ── Success path ────────────────────────────────────────────────────────────

  test('resolves with imageData, stats, and metadata on happy path', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    const canvas  = makeReadyCanvas();

    const payload = await prepareReportData(canvas, CONFIG);

    expect(payload.imageData).toBeInstanceOf(Uint8Array);
    expect(Array.from(payload.imageData.subarray(0, 8))).toEqual(
      Array.from(PNG_MAGIC_BYTES),
    );
    expect(payload.stats).toEqual(VALID_STATS_PARSED);
    expect(payload.metadata.storeName).toBe('Test Shop');
    expect(payload.metadata.storeId).toBe('store-report');
  });

  test('metadata.reportTitle contains "Heatmap Report"', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    const payload = await prepareReportData(makeReadyCanvas(), CONFIG);
    expect(payload.metadata.reportTitle).toMatch(/Heatmap Report/i);
  });

  test('uses default storeName "Untitled Store" when omitted', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    const payload = await prepareReportData(makeReadyCanvas(), {
      ...CONFIG,
      storeName: undefined,
    });
    expect(payload.metadata.storeName).toBe('Untitled Store');
  });

  // ── Canvas errors ───────────────────────────────────────────────────────────

  test('rejects when canvas.toBlob returns null', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));
    const canvas  = attachedCanvas();
    canvas.toBlob = jest.fn((cb: BlobCallback) => cb(null));

    await expect(prepareReportData(canvas, CONFIG)).rejects.toThrow(
      /canvasToBlob.*null/i,
    );
  });

  test('rejects when blob is not a valid PNG', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));
    const canvas   = attachedCanvas();
    const nonPng   = new Blob([new Uint8Array(32)], { type: 'image/png' });
    canvas.toBlob  = jest.fn((cb: BlobCallback) => cb(nonPng));

    await expect(prepareReportData(canvas, CONFIG)).rejects.toThrow(/not a valid PNG/i);
  });

  // ── Stats fetch errors ──────────────────────────────────────────────────────

  test('rejects when stats endpoint returns 404', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse({ error: 'not found' }, 404));
    const canvas = makeReadyCanvas();

    await expect(prepareReportData(canvas, CONFIG)).rejects.toThrow(/HTTP 404/);
  });

  test('rejects on network timeout / fetch rejection', async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError('Network request failed'));
    const canvas = makeReadyCanvas();

    await expect(prepareReportData(canvas, CONFIG)).rejects.toThrow(
      /Network request failed/,
    );
  });

  test('rejects when stats body fails validation', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse({ malformed: true }));
    const canvas = makeReadyCanvas();

    await expect(prepareReportData(canvas, CONFIG)).rejects.toThrow(
      /stats validation/i,
    );
  });

  // ── Metadata errors ─────────────────────────────────────────────────────────

  test('rejects when dateRange.start >= dateRange.end', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));
    const canvas = makeReadyCanvas();
    const same   = new Date('2026-06-01T00:00:00.000Z');

    await expect(
      prepareReportData(canvas, {
        ...CONFIG,
        dateRange: { start: same, end: same },
      }),
    ).rejects.toThrow(/metadata.*date range/i);
  });

  // ── Concurrency ─────────────────────────────────────────────────────────────

  test('concurrent calls share a single stats fetch (no duplicate requests)', async () => {
    let resolveFetch!: (r: Response) => void;
    const pendingFetch = new Promise<Response>((res) => { resolveFetch = res; });
    fetchSpy.mockReturnValueOnce(pendingFetch);

    const canvas1 = makeReadyCanvas();
    const canvas2 = makeReadyCanvas();

    const p1 = prepareReportData(canvas1, CONFIG);
    const p2 = prepareReportData(canvas2, CONFIG);

    resolveFetch(makeJsonResponse(VALID_STATS_WIRE));
    const [payload1, payload2] = await Promise.all([p1, p2]);

    // Stats fetch must have been issued exactly once.
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Both payloads contain the same stats.
    expect(payload1.stats).toEqual(VALID_STATS_PARSED);
    expect(payload2.stats).toEqual(VALID_STATS_PARSED);
  });

  test('two calls with different storeIds each issue their own request', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));

    const c1 = makeReadyCanvas();
    const c2 = makeReadyCanvas();

    await Promise.all([
      prepareReportData(c1, { ...CONFIG, storeId: 'store-x' }),
      prepareReportData(c2, { ...CONFIG, storeId: 'store-y' }),
    ]);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  // ── Cache freshness ─────────────────────────────────────────────────────────

  test('second call within cache window does not re-fetch stats', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));

    await prepareReportData(makeReadyCanvas(), CONFIG);
    await prepareReportData(makeReadyCanvas(), CONFIG);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('respects custom statsMaxAgeMs: 0 always re-fetches', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));

    await prepareReportData(makeReadyCanvas(), { ...CONFIG, statsMaxAgeMs: 0 });
    await prepareReportData(makeReadyCanvas(), { ...CONFIG, statsMaxAgeMs: 0 });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// sanitizeFilename
// ─────────────────────────────────────────────────────────────────────────────

describe('sanitizeFilename', () => {
  test('passes through alphanumeric and hyphen/underscore unchanged', () => {
    expect(sanitizeFilename('My-Shop_2')).toBe('My-Shop_2');
  });

  test('replaces spaces with underscores', () => {
    expect(sanitizeFilename('My Shop')).toBe('My_Shop');
  });

  test('replaces slashes, dots, and special chars', () => {
    const result = sanitizeFilename('Shop/v2.0 (beta)!');
    expect(result).not.toMatch(/[^a-zA-Z0-9_\-]/);
  });

  test('collapses consecutive underscores to one', () => {
    expect(sanitizeFilename('a  b')).toBe('a_b');    // two spaces → two → one underscore
    expect(sanitizeFilename('a__b')).toBe('a_b');
  });

  test('trims leading and trailing underscores', () => {
    expect(sanitizeFilename('  hello  ')).toBe('hello');
    expect(sanitizeFilename('__name__')).toBe('name');
  });

  test('truncates to 64 characters', () => {
    const long = 'a'.repeat(100);
    expect(sanitizeFilename(long).length).toBe(64);
  });

  test('returns "store" for empty string', () => {
    expect(sanitizeFilename('')).toBe('store');
  });

  test('returns "store" for string of only special chars', () => {
    expect(sanitizeFilename('!@#$%')).toBe('store');
  });

  test('preserves mixed-case', () => {
    expect(sanitizeFilename('MyStore')).toBe('MyStore');
  });

  test('result never contains characters unsafe for filenames', () => {
    const tricky = 'store/path\\name:file*name?"hello"<world>|pipe';
    const result = sanitizeFilename(tricky);
    expect(result).not.toMatch(/[^a-zA-Z0-9_\-]/);
    expect(result.length).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// generateDocxFilename
// ─────────────────────────────────────────────────────────────────────────────

describe('generateDocxFilename', () => {
  const FIXED_DATE = new Date('2026-03-28T15:30:00.000Z');

  test('follows heatmap_[name]_[YYYY-MM-DD].docx format', () => {
    const name = generateDocxFilename('My Shop', FIXED_DATE);
    expect(name).toMatch(/^heatmap_[a-zA-Z0-9_\-]+_\d{4}-\d{2}-\d{2}\.docx$/);
  });

  test('embeds sanitized store name', () => {
    const name = generateDocxFilename('My Shop!', FIXED_DATE);
    expect(name).toContain('My_Shop');
  });

  test('embeds date in YYYY-MM-DD format', () => {
    const name = generateDocxFilename('Store', FIXED_DATE);
    expect(name).toContain('2026-03-28');
  });

  test('ends with .docx extension', () => {
    expect(generateDocxFilename('Store', FIXED_DATE)).toMatch(/\.docx$/);
  });

  test('defaults date to today when not supplied', () => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const name     = generateDocxFilename('Store');
    expect(name).toContain(todayStr);
  });

  test('handles empty store name (falls back to "store")', () => {
    const name = generateDocxFilename('', FIXED_DATE);
    expect(name).toMatch(/^heatmap_store_/);
  });

  test('result contains no spaces or special characters', () => {
    const name = generateDocxFilename('My Shop / Café', FIXED_DATE);
    expect(name).not.toMatch(/[ \/\\:*?"<>|]/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// callWasmGenerateDocx
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal valid fake docx bytes (PK ZIP magic). */
const FAKE_DOCX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);

describe('callWasmGenerateDocx', () => {
  let wasmMock: jest.Mocked<WasmModule>;

  beforeEach(() => {
    wasmMock = { generateDocxReport: jest.fn(() => new Uint8Array(FAKE_DOCX)) };
    window.wasmModule = wasmMock;
  });

  afterEach(() => {
    delete window.wasmModule;
    jest.clearAllMocks();
  });

  test('returns Uint8Array produced by wasmModule.generateDocxReport', () => {
    const result = callWasmGenerateDocx(new Uint8Array([1, 2, 3]), VALID_STATS_PARSED);
    expect(result).toBeInstanceOf(Uint8Array);
    expect(Array.from(result)).toEqual(Array.from(FAKE_DOCX));
  });

  test('passes pngBytes as first argument to Wasm', () => {
    const pngBytes = new Uint8Array([10, 20, 30]);
    callWasmGenerateDocx(pngBytes, VALID_STATS_PARSED);
    expect(wasmMock.generateDocxReport).toHaveBeenCalledWith(
      pngBytes,
      expect.any(String),
    );
  });

  test('passes JSON.stringify(stats) as second argument to Wasm', () => {
    const pngBytes = new Uint8Array([1]);
    callWasmGenerateDocx(pngBytes, VALID_STATS_PARSED);
    const [, statsArg] = wasmMock.generateDocxReport.mock.calls[0];
    expect(statsArg).toBe(JSON.stringify(VALID_STATS_PARSED));
  });

  test('serialised statsJson contains all top-level stat fields', () => {
    callWasmGenerateDocx(new Uint8Array([1]), VALID_STATS_PARSED);
    const [, statsJson] = wasmMock.generateDocxReport.mock.calls[0];
    const parsed = JSON.parse(statsJson) as Record<string, unknown>;
    expect(parsed).toHaveProperty('totalClicks', VALID_STATS_PARSED.totalClicks);
    expect(parsed).toHaveProperty('totalMoves',  VALID_STATS_PARSED.totalMoves);
    expect(parsed).toHaveProperty('topRegions');
  });

  test('throws when window.wasmModule is undefined', () => {
    delete window.wasmModule;
    expect(() => callWasmGenerateDocx(new Uint8Array([1]), VALID_STATS_PARSED))
      .toThrow(/wasmModule:.*not loaded/i);
  });

  test('wraps a thrown string (Rust panic) with "wasmModule:" prefix', () => {
    wasmMock.generateDocxReport.mockImplementation(() => {
      throw 'panicked at: out of memory';
    });
    expect(() => callWasmGenerateDocx(new Uint8Array([1]), VALID_STATS_PARSED))
      .toThrow(/wasmModule:.*panicked at/i);
  });

  test('wraps a thrown Error object with "wasmModule:" prefix', () => {
    wasmMock.generateDocxReport.mockImplementation(() => {
      throw new Error('invalid PNG header');
    });
    expect(() => callWasmGenerateDocx(new Uint8Array([1]), VALID_STATS_PARSED))
      .toThrow(/wasmModule:.*invalid PNG header/i);
  });

  test('throws when Wasm returns an empty Uint8Array', () => {
    wasmMock.generateDocxReport.mockReturnValueOnce(new Uint8Array(0));
    expect(() => callWasmGenerateDocx(new Uint8Array([1]), VALID_STATS_PARSED))
      .toThrow(/wasmModule:.*empty or invalid/i);
  });

  test('throws when Wasm returns a non-Uint8Array value', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wasmMock.generateDocxReport.mockReturnValueOnce('not bytes' as any);
    expect(() => callWasmGenerateDocx(new Uint8Array([1]), VALID_STATS_PARSED))
      .toThrow(/wasmModule:.*empty or invalid/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// triggerBrowserDownload
// ─────────────────────────────────────────────────────────────────────────────

describe('triggerBrowserDownload', () => {
  let createObjectURLMock: jest.Mock<string>;
  let revokeObjectURLMock: jest.Mock<void>;
  let clickSpy:            jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();

    createObjectURLMock = jest.fn(() => 'blob:http://localhost/fake-id');
    revokeObjectURLMock = jest.fn();

    // jsdom does not implement these; install mocks on the URL global.
    Object.defineProperty(URL, 'createObjectURL', {
      value:        createObjectURLMock,
      configurable: true,
      writable:     true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value:        revokeObjectURLMock,
      configurable: true,
      writable:     true,
    });

    // Prevent jsdom from navigating when <a>.click() is called.
    clickSpy = jest
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    document.body.innerHTML = '';
  });

  test('creates a Blob with the docx MIME type', () => {
    const BlobSpy = jest.spyOn(global, 'Blob');
    triggerBrowserDownload(FAKE_DOCX, 'test.docx');
    expect(BlobSpy).toHaveBeenCalledWith(
      [FAKE_DOCX],
      expect.objectContaining({ type: DOCX_MIME_TYPE }),
    );
  });

  test('calls URL.createObjectURL with the Blob', () => {
    triggerBrowserDownload(FAKE_DOCX, 'test.docx');
    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    expect(createObjectURLMock.mock.calls[0][0]).toBeInstanceOf(Blob);
  });

  test('creates anchor with correct href from object URL', () => {
    const appendSpy = jest
      .spyOn(document.body, 'appendChild')
      .mockImplementation((node) => node);

    triggerBrowserDownload(FAKE_DOCX, 'test.docx');

    const anchor = appendSpy.mock.calls[0][0] as HTMLAnchorElement;
    expect(anchor.href).toBe('blob:http://localhost/fake-id');
  });

  test('creates anchor with the supplied download filename', () => {
    const appendSpy = jest
      .spyOn(document.body, 'appendChild')
      .mockImplementation((node) => node);

    triggerBrowserDownload(FAKE_DOCX, 'heatmap_Test_2026-03-28.docx');

    const anchor = appendSpy.mock.calls[0][0] as HTMLAnchorElement;
    expect(anchor.download).toBe('heatmap_Test_2026-03-28.docx');
  });

  test('calls anchor.click() to trigger the download', () => {
    triggerBrowserDownload(FAKE_DOCX, 'test.docx');
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  test('removes the anchor from document.body after click', () => {
    triggerBrowserDownload(FAKE_DOCX, 'test.docx');
    const anchors = document.body.querySelectorAll('a');
    expect(anchors.length).toBe(0);
  });

  test('anchor is not visible (display: none)', () => {
    const appendSpy = jest
      .spyOn(document.body, 'appendChild')
      .mockImplementation((node) => node);

    triggerBrowserDownload(FAKE_DOCX, 'test.docx');

    const anchor = appendSpy.mock.calls[0][0] as HTMLAnchorElement;
    expect(anchor.style.display).toBe('none');
  });

  test('revokeObjectURL is NOT called synchronously (before delay)', () => {
    triggerBrowserDownload(FAKE_DOCX, 'test.docx');
    expect(revokeObjectURLMock).not.toHaveBeenCalled();
  });

  test(`revokeObjectURL is called after REVOKE_DELAY_MS (${REVOKE_DELAY_MS} ms)`, () => {
    triggerBrowserDownload(FAKE_DOCX, 'test.docx');
    jest.advanceTimersByTime(REVOKE_DELAY_MS);
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:http://localhost/fake-id');
  });

  test('revokeObjectURL is called exactly once per download', () => {
    triggerBrowserDownload(FAKE_DOCX, 'first.docx');
    triggerBrowserDownload(FAKE_DOCX, 'second.docx');
    jest.advanceTimersByTime(REVOKE_DELAY_MS);
    expect(revokeObjectURLMock).toHaveBeenCalledTimes(2);
  });

  test('throws with "download:" prefix when Blob constructor throws', () => {
    jest.spyOn(global, 'Blob').mockImplementationOnce(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() => triggerBrowserDownload(FAKE_DOCX, 'test.docx'))
      .toThrow(/download:.*Blob/i);
  });

  test('throws with "download:" prefix when createObjectURL throws', () => {
    createObjectURLMock.mockImplementationOnce(() => {
      throw new Error('SecurityError');
    });
    expect(() => triggerBrowserDownload(FAKE_DOCX, 'test.docx'))
      .toThrow(/download:.*createObjectURL/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// triggerDocxDownload — full pipeline integration
// ─────────────────────────────────────────────────────────────────────────────

describe('triggerDocxDownload', () => {
  let fetchSpy:            jest.SpyInstance;
  let createObjectURLMock: jest.Mock<string>;
  let revokeObjectURLMock: jest.Mock<void>;
  let clickSpy:            jest.SpyInstance;
  let wasmMock:            jest.Mocked<WasmModule>;

  /** Canvas attached to DOM with a toBlob mock that returns a valid PNG. */
  function makeCanvas(): HTMLCanvasElement {
    const canvas  = document.createElement('canvas');
    canvas.width  = 64;
    canvas.height = 64;
    document.body.appendChild(canvas);
    canvas.toBlob = jest.fn((cb: BlobCallback) => {
      const data = new Uint8Array(PNG_MAGIC_BYTES.length + 16).fill(0);
      data.set(PNG_MAGIC_BYTES);
      cb(new Blob([data], { type: 'image/png' }));
    });
    return canvas;
  }

  const DOWNLOAD_CONFIG: PrepareReportConfig = {
    storeId:   'dl-store',
    storeName: 'Download Shop',
    dateRange: {
      start: new Date('2026-01-01T00:00:00.000Z'),
      end:   new Date('2026-03-28T00:00:00.000Z'),
    },
  };

  beforeEach(() => {
    _clearStatsCache();

    fetchSpy = jest.spyOn(global, 'fetch');

    wasmMock = { generateDocxReport: jest.fn(() => new Uint8Array(FAKE_DOCX)) };
    window.wasmModule = wasmMock;

    createObjectURLMock = jest.fn(() => 'blob:http://localhost/dl-id');
    revokeObjectURLMock = jest.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      value: createObjectURLMock, configurable: true, writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: revokeObjectURLMock, configurable: true, writable: true,
    });

    clickSpy = jest
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
  });

  afterEach(() => {
    document.body.innerHTML = '';
    delete window.wasmModule;
    jest.restoreAllMocks();
    _clearStatsCache();
  });

  // ── Happy path ──────────────────────────────────────────────────────────────

  test('resolves without throwing on the happy path', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    await expect(
      triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG),
    ).resolves.toBeUndefined();
  });

  test('calls Wasm with PNG bytes as first argument', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    await triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG);

    const [pngArg] = wasmMock.generateDocxReport.mock.calls[0];
    expect(pngArg).toBeInstanceOf(Uint8Array);
    // First 8 bytes must be PNG magic.
    expect(Array.from(pngArg.subarray(0, 8))).toEqual(Array.from(PNG_MAGIC_BYTES));
  });

  test('calls Wasm with serialised stats as second argument', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    await triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG);

    const [, statsJson] = wasmMock.generateDocxReport.mock.calls[0];
    const parsed = JSON.parse(statsJson) as Record<string, unknown>;
    expect(parsed).toHaveProperty('totalClicks', VALID_STATS_PARSED.totalClicks);
    expect(parsed).toHaveProperty('topRegions');
  });

  test('Wasm receives docx bytes as its return value', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    await triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG);

    // createObjectURL was given a Blob built from the fake docx bytes.
    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    const blob = createObjectURLMock.mock.calls[0][0] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe(DOCX_MIME_TYPE);
  });

  test('download link is clicked exactly once', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    await triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG);
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  test('filename matches heatmap_[storeName]_[YYYY-MM-DD].docx', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));

    const appendSpy = jest
      .spyOn(document.body, 'appendChild')
      .mockImplementation((node) => node);

    await triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG);

    const anchor = appendSpy.mock.calls.find(
      ([node]) => (node as HTMLElement).tagName === 'A',
    )?.[0] as HTMLAnchorElement | undefined;

    expect(anchor).toBeDefined();
    expect(anchor!.download).toMatch(/^heatmap_Download_Shop_2026-03-28\.docx$/);
  });

  test('filename is safe (no special characters)', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));

    const appendSpy = jest
      .spyOn(document.body, 'appendChild')
      .mockImplementation((node) => node);

    await triggerDocxDownload(makeCanvas(), {
      ...DOWNLOAD_CONFIG,
      storeName: 'Shop / Café & More!',
    });

    const anchor = appendSpy.mock.calls.find(
      ([node]) => (node as HTMLElement).tagName === 'A',
    )?.[0] as HTMLAnchorElement | undefined;

    expect(anchor).toBeDefined();
    expect(anchor!.download).not.toMatch(/[ \/\\:*?"<>|@&!]/);
  });

  // ── Error propagation ───────────────────────────────────────────────────────

  test('rejects when canvas.toBlob returns null', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));
    const canvas  = document.createElement('canvas');
    canvas.width  = 64; canvas.height = 64;
    document.body.appendChild(canvas);
    canvas.toBlob = jest.fn((cb: BlobCallback) => cb(null));

    await expect(triggerDocxDownload(canvas, DOWNLOAD_CONFIG))
      .rejects.toThrow(/canvasToBlob.*null/i);
  });

  test('rejects when stats endpoint returns 404', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse({ err: 'nf' }, 404));
    await expect(triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG))
      .rejects.toThrow(/HTTP 404/);
  });

  test('rejects when stats fetch fails with a network error', async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError('Network error'));
    await expect(triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG))
      .rejects.toThrow(/Network error/);
  });

  test('rejects with "wasmModule:" prefix on Wasm string error', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    wasmMock.generateDocxReport.mockImplementationOnce(() => {
      throw 'panicked at: render failed';
    });
    await expect(triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG))
      .rejects.toThrow(/wasmModule:.*panicked at/i);
  });

  test('rejects with "wasmModule:" prefix on Wasm Error object', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    wasmMock.generateDocxReport.mockImplementationOnce(() => {
      throw new Error('bad PNG dimensions');
    });
    await expect(triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG))
      .rejects.toThrow(/wasmModule:.*bad PNG dimensions/i);
  });

  test('rejects when wasmModule is not loaded', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    delete window.wasmModule;
    await expect(triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG))
      .rejects.toThrow(/wasmModule:.*not loaded/i);
  });

  test('rejects with "download:" prefix when createObjectURL throws', async () => {
    fetchSpy.mockResolvedValueOnce(makeJsonResponse(VALID_STATS_WIRE));
    createObjectURLMock.mockImplementationOnce(() => {
      throw new Error('SecurityError');
    });
    await expect(triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG))
      .rejects.toThrow(/download:.*createObjectURL/i);
  });

  // ── Wasm is not called when data preparation fails ──────────────────────────

  test('Wasm is not called when stats fetch fails', async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError('Network error'));
    await triggerDocxDownload(makeCanvas(), DOWNLOAD_CONFIG).catch(() => {});
    expect(wasmMock.generateDocxReport).not.toHaveBeenCalled();
  });

  test('Wasm is not called when canvas capture fails', async () => {
    fetchSpy.mockResolvedValue(makeJsonResponse(VALID_STATS_WIRE));
    const canvas  = document.createElement('canvas');
    canvas.width  = 64; canvas.height = 64;
    document.body.appendChild(canvas);
    canvas.toBlob = jest.fn((cb: BlobCallback) => cb(null));

    await triggerDocxDownload(canvas, DOWNLOAD_CONFIG).catch(() => {});
    expect(wasmMock.generateDocxReport).not.toHaveBeenCalled();
  });

  // ── Concurrency ─────────────────────────────────────────────────────────────

  test('two concurrent downloads share one stats fetch', async () => {
    let resolveFetch!: (r: Response) => void;
    const pendingFetch = new Promise<Response>((res) => { resolveFetch = res; });
    fetchSpy.mockReturnValueOnce(pendingFetch);

    const c1 = makeCanvas();
    const c2 = makeCanvas();

    const p1 = triggerDocxDownload(c1, DOWNLOAD_CONFIG);
    const p2 = triggerDocxDownload(c2, DOWNLOAD_CONFIG);

    resolveFetch(makeJsonResponse(VALID_STATS_WIRE));
    await Promise.all([p1, p2]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(2); // each download triggers its own click
  });
});
