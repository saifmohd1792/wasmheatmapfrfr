/**
 * Unit tests for dashboard.js utilities
 *
 * Runs under Jest with jsdom. Tests the pure utility functions:
 *   heatToColor, renderHeatmapOverlay, buildEmbedSnippet,
 *   fetchStats, fetchGrid (mocked fetch)
 */

import {
  heatToColor,
  renderHeatmapOverlay,
  buildEmbedSnippet,
  fetchStats,
  fetchGrid,
  canvasToPng,
} from '../dashboard.js';

// ── heatToColor ───────────────────────────────────────────────────────────────

describe('heatToColor()', () => {
  it('value=0 → pure blue [0,0,255]', () => {
    expect(heatToColor(0)).toEqual([0, 0, 255]);
  });

  it('value=127 → pure green [0,255,0]', () => {
    expect(heatToColor(127)).toEqual([0, 255, 0]);
  });

  it('value=255 → pure red [255,0,0]', () => {
    expect(heatToColor(255)).toEqual([255, 0, 0]);
  });

  it('clamps values below 0 to blue', () => {
    expect(heatToColor(-10)).toEqual([0, 0, 255]);
  });

  it('clamps values above 255 to red', () => {
    expect(heatToColor(999)).toEqual([255, 0, 0]);
  });

  it('midpoint of blue→green segment', () => {
    const [r, g, b] = heatToColor(64);
    expect(r).toBe(0);
    expect(g).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(0);
  });

  it('midpoint of green→red segment', () => {
    const [r, g, b] = heatToColor(191);
    expect(r).toBeGreaterThan(0);
    expect(g).toBeGreaterThan(0);
    expect(b).toBe(0);
  });
});

// ── renderHeatmapOverlay ──────────────────────────────────────────────────────

describe('renderHeatmapOverlay()', () => {
  function makeCanvas(w = 64, h = 32) {
    const canvas = document.createElement('canvas');
    canvas.width  = w;
    canvas.height = h;
    document.body.appendChild(canvas);
    return canvas;
  }

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('throws when canvas is not attached to the DOM', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 32;
    const grid = new Uint32Array(8); // 4 cols × 2 rows
    expect(() => renderHeatmapOverlay(canvas, grid)).toThrow('canvas:');
  });

  it('does not throw for a valid in-DOM canvas', () => {
    const canvas = makeCanvas(64, 32);
    const cols = Math.floor(64 / 16); // 4
    const rows = Math.floor(32 / 16); // 2
    const grid = new Uint32Array(cols * rows);
    expect(() => renderHeatmapOverlay(canvas, grid)).not.toThrow();
  });

  it('writes non-zero pixels for hot cells', () => {
    const canvas = makeCanvas(32, 16);
    const grid = new Uint32Array([255]); // 1 cell (32/16=2 cols × 16/16=1 row → but use 2-col)
    // Actually: 2 cols × 1 row = 2 cells
    const fullGrid = new Uint32Array(2);
    fullGrid[0] = 255;
    renderHeatmapOverlay(canvas, fullGrid);
    const ctx = canvas.getContext('2d');
    const data = ctx.getImageData(0, 0, 1, 1).data;
    // Hot cell should have red channel non-zero
    expect(data[0]).toBeGreaterThan(0); // red
  });

  it('accepts a custom alpha value', () => {
    const canvas = makeCanvas(16, 16);
    const grid = new Uint32Array([200]);
    expect(() => renderHeatmapOverlay(canvas, grid, 50)).not.toThrow();
  });

  it('logs a warning on size mismatch and zero-pads', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const canvas = makeCanvas(32, 16);
    // 2 cols × 1 row = 2 cells expected, pass 1
    const grid = new Uint32Array([100]);
    renderHeatmapOverlay(canvas, grid);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('size mismatch'));
    warnSpy.mockRestore();
  });
});

// ── buildEmbedSnippet ─────────────────────────────────────────────────────────

describe('buildEmbedSnippet()', () => {
  it('includes the siteId in the snippet', () => {
    const s = buildEmbedSnippet('my-site', 'tok123', 'http://localhost:3000');
    expect(s).toContain("window.__heatmapSiteId   = 'my-site'");
  });

  it('includes the token in the snippet', () => {
    const s = buildEmbedSnippet('my-site', 'tok123', 'http://localhost:3000');
    expect(s).toContain("window.__heatmapToken    = 'tok123'");
  });

  it('includes the server URL in the snippet and in the script src', () => {
    const s = buildEmbedSnippet('my-site', 'tok123', 'https://heatmap.example.com');
    expect(s).toContain("window.__heatmapEndpoint = 'https://heatmap.example.com'");
    expect(s).toContain('src="https://heatmap.example.com/tracker.js"');
  });

  it('uses placeholder values when arguments are empty', () => {
    const s = buildEmbedSnippet('', '', '');
    expect(s).toContain('YOUR_SITE_ID');
    expect(s).toContain('YOUR_COLLECT_TOKEN');
  });

  it('returns a string containing a <script> tag', () => {
    const s = buildEmbedSnippet('s', 't', 'http://localhost:3000');
    expect(s).toContain('<script>');
  });
});

// ── fetchStats ────────────────────────────────────────────────────────────────

describe('fetchStats()', () => {
  const mockStats = {
    total_clicks: 100, total_moves: 500, session_count: 10,
    average_heat: 42, max_heat_value: 200, scroll_depth_avg: 0.6,
    timestamp_generated: '2026-01-01T00:00:00Z', top_regions: [],
  };

  afterEach(() => { jest.restoreAllMocks(); });

  it('fetches from the correct URL', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => mockStats,
    });
    await fetchStats('my-site', 'http://localhost:3000', 'token123');
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/heatmap/my-site/stats',
      expect.objectContaining({ headers: { Authorization: 'token123' } }),
    );
  });

  it('returns parsed JSON on success', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => mockStats,
    });
    const result = await fetchStats('my-site', 'http://localhost:3000', '');
    expect(result).toEqual(mockStats);
  });

  it('throws on non-2xx response', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false, status: 404, statusText: 'Not Found',
      json: async () => ({}),
    });
    await expect(fetchStats('missing', 'http://localhost:3000', '')).rejects.toThrow('404');
  });
});

// ── fetchGrid ─────────────────────────────────────────────────────────────────

describe('fetchGrid()', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it('decodes base64 gridData and returns a Uint32Array', async () => {
    // 2 cells, little-endian u32: [1, 2]
    const buf = new Uint8Array(8);
    const view = new DataView(buf.buffer);
    view.setUint32(0, 1, true);
    view.setUint32(4, 2, true);
    const b64 = btoa(String.fromCharCode(...buf));

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        gridData: b64, gridWidth: 2, gridHeight: 1, stats: null,
      }),
    });

    const result = await fetchGrid('my-site', 'http://localhost:3000', '');
    expect(result.gridData).toBeInstanceOf(Uint32Array);
    expect(result.gridWidth).toBe(2);
    expect(result.gridHeight).toBe(1);
  });

  it('throws on HTTP error', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false, status: 500, statusText: 'Server Error',
      json: async () => ({}),
    });
    await expect(fetchGrid('x', 'http://localhost:3000', '')).rejects.toThrow('500');
  });
});
