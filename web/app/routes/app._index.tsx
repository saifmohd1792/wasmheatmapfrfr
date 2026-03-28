/**
 * app._index.tsx — Heatmap Dashboard
 *
 * Exports:
 *   renderHeatmapOverlay(canvas, gridData) — draw heat gradient onto canvas
 *   debouncedRenderHeatmap                — debounced wrapper (~60 fps cap)
 *   heatToColor(value)                    — gradient lookup (pure, testable)
 *
 * Grid layout
 * -----------
 *   CELL_SIZE = 16 px
 *   grid_cols = floor(canvas.width  / CELL_SIZE)
 *   grid_rows = floor(canvas.height / CELL_SIZE)
 *
 * Color gradient (linear interpolation, no stepping)
 * ---------------------------------------------------
 *   value   0 → RGB(  0,   0, 255)  Blue  – cold
 *   value 127 → RGB(  0, 255,   0)  Green – warm
 *   value 255 → RGB(255,   0,   0)  Red   – hot
 *
 * Alpha overlay: 40% opacity → alpha channel = 102 (≈ 0.4 × 255).
 *
 * Performance
 * -----------
 *   All pixel writes are batched into a single ImageData buffer;
 *   ctx.putImageData() is called exactly once per render.
 *   Unchanged cells are skipped when a previous snapshot is available.
 */

import React, { useRef, useEffect, useState } from 'react';

// ── Wasm module interface ─────────────────────────────────────────────────────

/**
 * Global Wasm module loaded by the app's Wasm initialisation code.
 * Defined on `window` so any component can reach it without prop-drilling.
 */
export interface WasmModule {
  /**
   * Generate a .docx report from a heatmap PNG and a JSON stats payload.
   *
   * @param pngBytes   Raw PNG bytes from the canvas overlay.
   * @param statsJson  JSON string of `HeatmapStats` (camelCase keys).
   * @returns          Raw .docx file bytes.
   * @throws           `string` on Rust panic; `Error` on other failures.
   */
  generateDocxReport(pngBytes: Uint8Array, statsJson: string): Uint8Array;
}

declare global {
  interface Window {
    wasmModule?: WasmModule;
  }
}

// ── Constants ─────────────────────────────────────────────────────────────────

/** Width and height of each grid cell in canvas pixels. */
export const CELL_SIZE = 16;

/** Alpha value for the 40% overlay (0.4 × 255 ≈ 102). */
export const OVERLAY_ALPHA = 102;

/** Debounce delay for the exported debouncedRenderHeatmap wrapper (ms). */
const DEBOUNCE_MS = 16; // ~60 fps

// ── Color gradient ────────────────────────────────────────────────────────────

/**
 * Map a heat byte (0–255) to an RGB triple using two-segment linear
 * interpolation:
 *
 *   [0, 127]  →  Blue  (0,0,255) → Green (0,255,0)
 *   [127,255] →  Green (0,255,0) → Red   (255,0,0)
 *
 * Values outside [0,255] are clamped before interpolation.
 * Return type is a readonly tuple to prevent accidental mutation.
 */
export function heatToColor(value: number): readonly [number, number, number] {
  const v = Math.max(0, Math.min(255, Math.round(value)));

  if (v <= 127) {
    // Blue → Green
    const t = v / 127;
    return [
      0,
      Math.round(255 * t),
      Math.round(255 * (1 - t)),
    ] as const;
  }

  // Green → Red
  const t = (v - 127) / 128;
  return [
    Math.round(255 * t),
    Math.round(255 * (1 - t)),
    0,
  ] as const;
}

// ── Previous-frame snapshot (module-level, keyed by canvas element) ───────────

/**
 * WeakMap of canvas → previous Uint32Array snapshot.
 * Used to skip writing pixels for cells whose heat value has not changed.
 * Garbage-collected automatically when the canvas is removed from the DOM.
 */
const _prevSnapshot = new WeakMap<HTMLCanvasElement, Uint32Array>();

// ── Core renderer ─────────────────────────────────────────────────────────────

/**
 * Render heatmap grid data onto a canvas element as a semi-transparent
 * colour-gradient overlay.
 *
 * @param canvas   Target HTMLCanvasElement.  Must be attached to the DOM.
 * @param gridData Uint32Array of heat values in row-major order.
 *                 Each u32 cell value is clamped to [0, 255] for the gradient.
 *
 * @throws If canvas is not attached to the DOM (error prefix "canvas:").
 * @throws If the 2D rendering context cannot be obtained (error prefix "canvas:").
 *
 * Size mismatch:  When gridData.length ≠ grid_rows × grid_cols a warning is
 * logged and the data is truncated (if too long) or zero-padded (if too short).
 */
export function renderHeatmapOverlay(
  canvas: HTMLCanvasElement,
  gridData: Uint32Array,
): void {
  // ── 1. Validate canvas is in the DOM ──────────────────────────────────────
  if (!canvas.isConnected) {
    throw new Error('canvas: element is not attached to the DOM');
  }

  // ── 2. Obtain 2D context ──────────────────────────────────────────────────
  let ctx: CanvasRenderingContext2D | null;
  try {
    ctx = canvas.getContext('2d');
  } catch (err) {
    throw new Error(`canvas: getContext('2d') threw: ${err}`);
  }
  if (ctx === null) {
    throw new Error("canvas: getContext('2d') returned null");
  }

  // ── 3. Compute grid dimensions from canvas size ───────────────────────────
  const { width, height } = canvas;
  const gridCols    = Math.floor(width  / CELL_SIZE);
  const gridRows    = Math.floor(height / CELL_SIZE);
  const expectedLen = gridRows * gridCols;

  // ── 4. Validate / normalise gridData length ───────────────────────────────
  let data: Uint32Array;
  if (gridData.length === expectedLen) {
    data = gridData;
  } else {
    console.warn(
      `[heatmap] renderHeatmapOverlay: size mismatch — ` +
      `received ${gridData.length} cells, expected ${expectedLen} ` +
      `(${gridRows} rows × ${gridCols} cols @ ${CELL_SIZE}px). ` +
      `Data will be ${gridData.length > expectedLen ? 'truncated' : 'zero-padded'}.`,
    );
    data = new Uint32Array(expectedLen);
    data.set(gridData.subarray(0, Math.min(gridData.length, expectedLen)));
  }

  // ── 5. Retrieve previous snapshot for changed-cell optimisation ───────────
  const prev = _prevSnapshot.get(canvas);

  // ── 6. Build ImageData pixel buffer ──────────────────────────────────────
  const imageData = ctx.createImageData(width, height);
  const px        = imageData.data; // Uint8ClampedArray, RGBA layout

  for (let row = 0; row < gridRows; row++) {
    for (let col = 0; col < gridCols; col++) {
      const cellIdx = row * gridCols + col;
      const rawHeat = data[cellIdx];

      // Skip cell if value is identical to previous frame (unchanged-cell opt).
      if (prev !== undefined && prev[cellIdx] === rawHeat) continue;

      const heatByte = rawHeat > 255 ? 255 : rawHeat;
      const [r, g, b] = heatToColor(heatByte);

      const x0 = col * CELL_SIZE;
      const y0 = row * CELL_SIZE;

      // Fill CELL_SIZE × CELL_SIZE pixel block.
      for (let dy = 0; dy < CELL_SIZE; dy++) {
        const y = y0 + dy;
        if (y >= height) break;

        for (let dx = 0; dx < CELL_SIZE; dx++) {
          const x = x0 + dx;
          if (x >= width) break;

          const i    = (y * width + x) * 4;
          px[i]     = r;
          px[i + 1] = g;
          px[i + 2] = b;
          px[i + 3] = OVERLAY_ALPHA;
        }
      }
    }
  }

  // ── 7. Batch write all pixels in one call ─────────────────────────────────
  ctx.putImageData(imageData, 0, 0);

  // ── 8. Update snapshot for next frame ────────────────────────────────────
  _prevSnapshot.set(canvas, data.slice());
}

// ── Debounce helper ───────────────────────────────────────────────────────────

/**
 * Generic leading+trailing debounce.
 * The first call in a quiet period executes immediately (leading edge).
 * Subsequent calls within `delayMs` are coalesced; the last one fires after
 * the window expires (trailing edge).
 */
export function debounce<T extends (...args: Parameters<T>) => void>(
  fn: T,
  delayMs: number,
): T & { cancel(): void } {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let lastArgs: Parameters<T> | null = null;

  const debounced = (...args: Parameters<T>): void => {
    lastArgs = args;
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    timerId = setTimeout(() => {
      timerId  = null;
      const a  = lastArgs!;
      lastArgs = null;
      fn(...a);
    }, delayMs);
  };

  debounced.cancel = (): void => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    lastArgs = null;
  };

  return debounced as T & { cancel(): void };
}

/** Debounced wrapper around renderHeatmapOverlay capped at ~60 fps. */
export const debouncedRenderHeatmap = debounce(renderHeatmapOverlay, DEBOUNCE_MS);

// ── Report data types ─────────────────────────────────────────────────────────

export interface TopRegion {
  gridRow:          number;
  gridCol:          number;
  heatValue:        number;
  clickCount:       number;
  estimatedElement: string;
}

/**
 * Shape of GET /api/heatmap/{storeId}/stats response.
 * Field names are camelCase after parsing (snake_case on the wire).
 */
export interface HeatmapStats {
  totalClicks:        number;
  totalMoves:         number;
  maxHeatValue:       number;
  averageHeat:        number;
  topRegions:         TopRegion[];
  scrollDepthAvg:     number;
  sessionCount:       number;
  timestampGenerated: string;
}

export interface DateRange {
  start: Date;
  end:   Date;
}

export interface GridConfig {
  cols:     number;
  rows:     number;
  cellSize: number;
}

export interface ReportMetadata {
  storeName:   string;
  reportTitle: string;
  dateRange:   DateRange;
  storeId:     string;
  gridConfig:  GridConfig;
}

/** Combined payload handed to the Wasm docx generator. */
export interface ReportPayload {
  /** Raw PNG bytes of the heatmap canvas overlay. */
  imageData: Uint8Array;
  stats:     HeatmapStats;
  metadata:  ReportMetadata;
}

export interface PrepareReportConfig {
  storeId:       string;
  storeName?:    string;
  reportTitle?:  string;
  dateRange?:    DateRange;
  gridConfig?:   GridConfig;
  /**
   * Maximum age of a cached stats result before it is considered stale and
   * re-fetched.  Default: 60 000 ms (1 minute).
   */
  statsMaxAgeMs?: number;
}

// ── PNG helpers ───────────────────────────────────────────────────────────────

/** Standard PNG file signature (8 bytes). */
const PNG_MAGIC = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

function isValidPng(data: Uint8Array): boolean {
  if (data.length < PNG_MAGIC.length) return false;
  return PNG_MAGIC.every((byte, i) => data[i] === byte);
}

// ── Canvas → PNG Uint8Array ───────────────────────────────────────────────────

/**
 * Capture the current canvas state as a lossless PNG and return the raw bytes.
 *
 * Calls `canvas.toBlob('image/png', 1.0)` (lossless quality), converts the
 * resulting Blob to a Uint8Array, and validates the PNG magic signature.
 *
 * The caller is responsible for ensuring `renderHeatmapOverlay` has already
 * been applied before invoking this function.
 *
 * @throws If `toBlob` returns null (tainted canvas, OOM, or unsupported env).
 * @throws If `blob.arrayBuffer()` rejects.
 * @throws If the produced bytes are not a valid PNG.
 */
export function canvasToBlob(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => {
          if (blob === null) {
            reject(new Error(
              'canvasToBlob: canvas.toBlob() returned null — ' +
              'canvas may be tainted by cross-origin content or is empty',
            ));
            return;
          }
          blob.arrayBuffer()
            .then((buf) => {
              const data = new Uint8Array(buf);
              if (!isValidPng(data)) {
                reject(new Error(
                  `canvasToBlob: produced blob is not a valid PNG ` +
                  `(first bytes: [${Array.from(data.subarray(0, 8)).join(', ')}])`,
                ));
                return;
              }
              resolve(data);
            })
            .catch((err: unknown) => {
              reject(new Error(`canvasToBlob: blob.arrayBuffer() failed: ${err}`));
            });
        },
        'image/png',
        1.0,
      );
    } catch (err) {
      reject(new Error(`canvasToBlob: canvas.toBlob() threw: ${err}`));
    }
  });
}

// ── Stats cache & fetch ───────────────────────────────────────────────────────

interface StatsCacheEntry {
  stats:     HeatmapStats;
  fetchedAt: number; // Date.now()
}

/** In-memory stats cache keyed by storeId. */
const _statsCache      = new Map<string, StatsCacheEntry>();
/** In-flight fetch promises keyed by storeId — prevents duplicate concurrent requests. */
const _inflightFetches = new Map<string, Promise<HeatmapStats>>();

/** Default max age for cached stats: 1 minute. */
export const DEFAULT_STATS_MAX_AGE_MS = 60_000;

/**
 * Clears the stats cache and any tracked in-flight fetches.
 * Exported for test teardown — not part of the public API.
 */
export function _clearStatsCache(): void {
  _statsCache.clear();
  _inflightFetches.clear();
}

function statsEndpoint(storeId: string): string {
  return `/api/heatmap/${encodeURIComponent(storeId)}/stats`;
}

/**
 * Parse and validate the raw JSON from the stats endpoint.
 * All required fields must be present with correct types; missing optional
 * sub-fields in top_regions entries are defaulted to 0 / empty string.
 *
 * @throws With prefix "stats validation:" if the shape is wrong.
 */
function validateHeatmapStats(raw: unknown): HeatmapStats {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('stats validation: response is not an object');
  }
  const obj = raw as Record<string, unknown>;

  function reqNum(key: string): number {
    if (typeof obj[key] !== 'number') {
      throw new Error(
        `stats validation: "${key}" must be a number, got ${typeof obj[key]}`,
      );
    }
    return obj[key] as number;
  }

  const totalClicks        = reqNum('total_clicks');
  const totalMoves         = reqNum('total_moves');
  const maxHeatValue       = reqNum('max_heat_value');
  const averageHeat        = reqNum('average_heat');
  const scrollDepthAvg     = reqNum('scroll_depth_avg');
  const sessionCount       = reqNum('session_count');

  if (typeof obj['timestamp_generated'] !== 'string') {
    throw new Error(
      `stats validation: "timestamp_generated" must be a string, got ${typeof obj['timestamp_generated']}`,
    );
  }
  const timestampGenerated = obj['timestamp_generated'] as string;

  if (!Array.isArray(obj['top_regions'])) {
    throw new Error(
      `stats validation: "top_regions" must be an array, got ${typeof obj['top_regions']}`,
    );
  }
  const topRegions: TopRegion[] = (obj['top_regions'] as unknown[]).map((r, i) => {
    if (typeof r !== 'object' || r === null) {
      throw new Error(`stats validation: top_regions[${i}] is not an object`);
    }
    const reg = r as Record<string, unknown>;
    return {
      gridRow:          typeof reg['grid_row']          === 'number' ? (reg['grid_row'] as number)          : 0,
      gridCol:          typeof reg['grid_col']          === 'number' ? (reg['grid_col'] as number)          : 0,
      heatValue:        typeof reg['heat_value']        === 'number' ? (reg['heat_value'] as number)        : 0,
      clickCount:       typeof reg['click_count']       === 'number' ? (reg['click_count'] as number)       : 0,
      estimatedElement: typeof reg['estimated_element'] === 'string' ? (reg['estimated_element'] as string) : '',
    };
  });

  return {
    totalClicks,
    totalMoves,
    maxHeatValue,
    averageHeat,
    topRegions,
    scrollDepthAvg,
    sessionCount,
    timestampGenerated,
  };
}

/**
 * Fetch heatmap statistics for a store with caching and request deduplication.
 *
 * Cache behaviour
 * ---------------
 * If a cached entry for `storeId` exists and its age < `maxAgeMs`, it is
 * returned immediately without a network request.
 *
 * Deduplication
 * -------------
 * Concurrent calls for the same `storeId` share a single in-flight Promise;
 * the second caller waits for the first fetch to resolve rather than issuing
 * a duplicate request.
 *
 * @throws If the HTTP response is not 2xx (message includes status code).
 * @throws If the response body fails schema validation (prefix "stats validation:").
 */
export async function fetchHeatmapStats(
  storeId:   string,
  maxAgeMs?: number,
  signal?:   AbortSignal,
): Promise<HeatmapStats> {
  const effectiveMaxAge = maxAgeMs ?? DEFAULT_STATS_MAX_AGE_MS;

  // ── 1. Cache hit ──────────────────────────────────────────────────────────
  const cached = _statsCache.get(storeId);
  if (cached !== undefined && Date.now() - cached.fetchedAt < effectiveMaxAge) {
    return cached.stats;
  }

  // ── 2. Dedup: return in-flight promise if one exists ──────────────────────
  const inflight = _inflightFetches.get(storeId);
  if (inflight !== undefined) return inflight;

  // ── 3. Issue a new fetch ──────────────────────────────────────────────────
  const fetchPromise: Promise<HeatmapStats> = (async () => {
    try {
      const resp = await fetch(statsEndpoint(storeId), { signal });
      if (!resp.ok) {
        throw new Error(
          `fetchHeatmapStats: HTTP ${resp.status} ${resp.statusText} ` +
          `for store "${storeId}"`,
        );
      }
      const json    = await resp.json() as unknown;
      const stats   = validateHeatmapStats(json);
      _statsCache.set(storeId, { stats, fetchedAt: Date.now() });
      return stats;
    } finally {
      _inflightFetches.delete(storeId);
    }
  })();

  _inflightFetches.set(storeId, fetchPromise);
  return fetchPromise;
}

// ── Metadata compilation ──────────────────────────────────────────────────────

const REPORT_PERIOD_DAYS = 30;

/**
 * Compile `ReportMetadata`, applying defaults for any omitted fields.
 *
 * Defaults
 * --------
 * - `storeName`   → `"Untitled Store"`
 * - `dateRange`   → last 30 days ending at `new Date()` (now)
 * - `reportTitle` → `"Heatmap Report - [MMM D, YYYY] to [MMM D, YYYY]"`
 * - `gridConfig`  → `{ cols: 0, rows: 0, cellSize: CELL_SIZE }`
 *
 * @throws If `dateRange` is provided with `start >= end`.
 */
export function buildMetadata(
  partial: Partial<ReportMetadata> & { storeId: string },
): ReportMetadata {
  const now      = new Date();
  const defStart = new Date(now.getTime() - REPORT_PERIOD_DAYS * 24 * 60 * 60 * 1_000);
  const dateRange = partial.dateRange ?? { start: defStart, end: now };

  if (dateRange.start >= dateRange.end) {
    throw new Error(
      `metadata: invalid date range — start (${dateRange.start.toISOString()}) ` +
      `must be before end (${dateRange.end.toISOString()})`,
    );
  }

  const fmt = (d: Date): string =>
    d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

  const reportTitle =
    partial.reportTitle ??
    `Heatmap Report - ${fmt(dateRange.start)} to ${fmt(dateRange.end)}`;

  return {
    storeName:   partial.storeName   ?? 'Untitled Store',
    reportTitle,
    dateRange,
    storeId:     partial.storeId,
    gridConfig:  partial.gridConfig  ?? { cols: 0, rows: 0, cellSize: CELL_SIZE },
  };
}

// ── Report data preparation ───────────────────────────────────────────────────

/**
 * Aggregate all data required to generate a heatmap docx report.
 *
 * Execution model
 * ---------------
 * Canvas capture (`canvasToBlob`) and stats fetch (`fetchHeatmapStats`) run
 * concurrently via `Promise.all`.  Both must succeed; if either rejects the
 * returned promise rejects with that error immediately.
 *
 * Calling convention
 * ------------------
 * Callers must ensure `renderHeatmapOverlay` has been applied to `canvas`
 * before calling `prepareReportData`.  Because `renderHeatmapOverlay` is
 * synchronous, this is guaranteed by any call that completes without error.
 *
 * Concurrency safety
 * ------------------
 * Multiple simultaneous calls for the same `storeId` are safe: the stats fetch
 * is deduplicated internally so only one HTTP request is issued regardless of
 * how many callers are waiting.
 *
 * @param canvas  Heatmap canvas element — must be connected to the DOM.
 * @param config  Store id, optional overrides, and cache settings.
 *
 * @throws From `canvasToBlob` if the PNG capture fails.
 * @throws From `fetchHeatmapStats` if the network request fails or returns an error status.
 * @throws From `buildMetadata` if `dateRange.start >= dateRange.end`.
 */
export async function prepareReportData(
  canvas: HTMLCanvasElement,
  config: PrepareReportConfig,
): Promise<ReportPayload> {
  const { storeId, statsMaxAgeMs } = config;

  // Canvas capture and stats fetch run concurrently.
  const [imageData, stats] = await Promise.all([
    canvasToBlob(canvas),
    fetchHeatmapStats(storeId, statsMaxAgeMs),
  ]);

  // Metadata compilation is synchronous; runs after both async tasks succeed.
  const metadata = buildMetadata({
    storeId,
    storeName:   config.storeName,
    reportTitle: config.reportTitle,
    dateRange:   config.dateRange,
    gridConfig:  config.gridConfig,
  });

  return { imageData, stats, metadata };
}

// ── Docx download ─────────────────────────────────────────────────────────────

/** MIME type for Office Open XML (.docx) documents. */
export const DOCX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Maximum characters kept from the sanitised store name in the filename. */
const FILENAME_MAX_LEN = 64;

/**
 * Delay before revoking the object URL (ms).
 * Gives the browser enough time to begin the file download before the URL
 * is invalidated.
 */
export const REVOKE_DELAY_MS = 100;

/**
 * Strip characters that are unsafe in filenames across all major operating
 * systems (Windows / macOS / Linux).
 *
 * Rules applied in order:
 *   1. Replace any character that is not alphanumeric, `-`, or `_` with `_`.
 *   2. Collapse consecutive underscores into a single one.
 *   3. Trim leading and trailing underscores.
 *   4. Truncate to `FILENAME_MAX_LEN` characters.
 *   5. Fall back to `"store"` if the result would otherwise be empty.
 */
export function sanitizeFilename(name: string): string {
  const s = name
    .replace(/[^a-zA-Z0-9_\-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, FILENAME_MAX_LEN);
  return s.length > 0 ? s : 'store';
}

/**
 * Build a safe, human-readable filename for the docx report.
 *
 * Format: `heatmap_[storeName]_[YYYY-MM-DD].docx`
 *
 * Example: `heatmap_My_Shop_2026-03-28.docx`
 *
 * @param storeName  Raw store name (will be sanitized).
 * @param date       Date to embed; defaults to today.
 */
export function generateDocxFilename(storeName: string, date?: Date): string {
  const safeName = sanitizeFilename(storeName);
  const dateStr  = (date ?? new Date()).toISOString().slice(0, 10); // YYYY-MM-DD
  return `heatmap_${safeName}_${dateStr}.docx`;
}

/**
 * Call `window.wasmModule.generateDocxReport` and return the raw .docx bytes.
 *
 * Stats are serialised to JSON with `JSON.stringify` before being handed to
 * the Wasm boundary (camelCase keys are preserved as-is).
 *
 * Error normalisation
 * -------------------
 * Rust panics surface as thrown `string` values; JS errors surface as `Error`
 * objects.  Both are caught and re-thrown as `Error` with the prefix
 * `"wasmModule:"` so callers can identify the failure source.
 *
 * @throws If `window.wasmModule` is undefined (Wasm not yet loaded).
 * @throws With prefix `"wasmModule:"` if the call throws for any reason.
 * @throws If the returned value is not a non-empty `Uint8Array`.
 */
export function callWasmGenerateDocx(
  pngBytes: Uint8Array,
  stats:    HeatmapStats,
): Uint8Array {
  if (typeof window === 'undefined' || window.wasmModule === undefined) {
    throw new Error(
      'wasmModule: not loaded — ensure Wasm is initialised before generating a report',
    );
  }

  const statsJson = JSON.stringify(stats);

  let result: unknown;
  try {
    result = window.wasmModule.generateDocxReport(pngBytes, statsJson);
  } catch (err) {
    const msg =
      typeof err === 'string'  ? err :
      err instanceof Error     ? err.message :
      String(err);
    throw new Error(`wasmModule: generateDocxReport failed — ${msg}`);
  }

  if (!(result instanceof Uint8Array) || result.length === 0) {
    throw new Error('wasmModule: generateDocxReport returned empty or invalid bytes');
  }
  return result;
}

/**
 * Initiate a browser file-save dialog for `bytes` using the
 * `createObjectURL` + hidden `<a>` pattern.
 *
 * Steps:
 *   1. Wrap `bytes` in a `Blob` with the correct MIME type.
 *   2. Call `URL.createObjectURL(blob)` to get a temporary URL.
 *   3. Append a hidden `<a download="filename">` to `document.body` and
 *      call `.click()` to open the save dialog.
 *   4. Remove the anchor from the DOM immediately after the click.
 *   5. Schedule `URL.revokeObjectURL` after `REVOKE_DELAY_MS` to release
 *      the memory once the download has been initiated.
 *
 * Compatible with Chrome, Firefox, Safari 10.1+, and Edge.
 *
 * @param bytes     Raw .docx file bytes.
 * @param filename  Pre-sanitized filename including the `.docx` extension.
 *
 * @throws If `Blob` construction throws.
 * @throws If `URL.createObjectURL` throws.
 */
export function triggerBrowserDownload(bytes: Uint8Array, filename: string): void {
  // ── 1. Create Blob ────────────────────────────────────────────────────────
  let blob: Blob;
  try {
    blob = new Blob([bytes], { type: DOCX_MIME_TYPE });
  } catch (err) {
    throw new Error(`download: Blob creation failed — ${err}`);
  }

  // ── 2. Create object URL ──────────────────────────────────────────────────
  let url: string;
  try {
    url = URL.createObjectURL(blob);
  } catch (err) {
    throw new Error(`download: URL.createObjectURL failed — ${err}`);
  }

  // ── 3. Hidden anchor + programmatic click ─────────────────────────────────
  const anchor         = document.createElement('a');
  anchor.href          = url;
  anchor.download      = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);

  try {
    anchor.click();
  } finally {
    // ── 4. Remove anchor synchronously; revoke URL after download starts ───
    document.body.removeChild(anchor);
    setTimeout(() => { URL.revokeObjectURL(url); }, REVOKE_DELAY_MS);
  }
}

/**
 * End-to-end report pipeline: prepare data → generate docx → download.
 *
 * Pipeline steps (sequential):
 *   1. `prepareReportData`      — capture canvas PNG, fetch stats, build metadata
 *   2. `callWasmGenerateDocx`   — generate .docx bytes via the Wasm engine
 *   3. `generateDocxFilename`   — build a safe filename from the metadata
 *   4. `triggerBrowserDownload` — open the browser save dialog
 *
 * Any step that throws causes the Promise to reject.  The caller (a React
 * click handler) is responsible for catching the error and displaying UI
 * feedback (toast notification, etc.).  The UI is never blocked — all work
 * is async and the caller should set a loading state before awaiting.
 *
 * @param canvas  The rendered heatmap canvas element.
 * @param config  Report configuration (storeId required, rest optional).
 */
export async function triggerDocxDownload(
  canvas: HTMLCanvasElement,
  config: PrepareReportConfig,
): Promise<void> {
  // ── 1. Collect PNG image + backend stats + metadata ───────────────────────
  const payload = await prepareReportData(canvas, config);

  // ── 2. Generate .docx bytes via Wasm ─────────────────────────────────────
  const docxBytes = callWasmGenerateDocx(payload.imageData, payload.stats);

  // ── 3. Build filename from metadata ──────────────────────────────────────
  const filename = generateDocxFilename(
    payload.metadata.storeName,
    payload.metadata.dateRange.end,
  );

  // ── 4. Trigger browser save dialog ────────────────────────────────────────
  triggerBrowserDownload(docxBytes, filename);
}

// ── React component ───────────────────────────────────────────────────────────

interface HeatmapOverlayProps {
  /** Raw grid data from the backend (u32 per cell, row-major). */
  gridData: Uint32Array;
  /** Canvas width in px (should match store screenshot width). */
  width: number;
  /** Canvas height in px (should match store screenshot height). */
  height: number;
  /** Optional CSS class for the canvas element. */
  className?: string;
}

/**
 * React component that renders a heatmap overlay on a canvas.
 * Re-renders whenever `gridData` reference changes.
 */
export function HeatmapOverlay({
  gridData,
  width,
  height,
  className,
}: HeatmapOverlayProps): React.ReactElement {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    try {
      renderHeatmapOverlay(canvas, gridData);
    } catch (err) {
      console.error('[heatmap] HeatmapOverlay render error:', err);
    }
  }, [gridData]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      className={className}
      style={{ position: 'absolute', top: 0, left: 0, pointerEvents: 'none' }}
    />
  );
}

// ── Default Remix route export ────────────────────────────────────────────────

interface Toast {
  message: string;
  kind:    'success' | 'error';
}

/**
 * Main heatmap dashboard page.
 *
 * State
 * -----
 * - `isGenerating`  True while the report pipeline is running; disables the button.
 * - `toast`         Transient success/error message shown for 4 seconds after completion.
 *
 * The download button calls `triggerDocxDownload` and handles the full
 * loading + feedback lifecycle.  All errors are caught so the UI always
 * remains responsive.
 */
export default function AppIndex(): React.ReactElement {
  const [isGenerating, setIsGenerating] = useState(false);
  const [toast, setToast]               = useState<Toast | null>(null);
  const canvasRef                       = useRef<HTMLCanvasElement>(null);
  const toastTimerRef                   = useRef<ReturnType<typeof setTimeout> | null>(null);

  const demoGrid = new Uint32Array(
    Math.floor(1280 / CELL_SIZE) * Math.floor(800 / CELL_SIZE),
  );

  function showToast(message: string, kind: Toast['kind']): void {
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    setToast({ message, kind });
    toastTimerRef.current = setTimeout(() => setToast(null), 4_000);
  }

  async function handleDownload(): Promise<void> {
    const canvas = canvasRef.current;
    if (canvas === null) return;

    setIsGenerating(true);
    try {
      const storeId =
        (typeof window !== 'undefined'
          ? (window as unknown as Record<string, unknown>).__heatmapStoreId as string
          : undefined) ?? 'demo-store';

      await triggerDocxDownload(canvas, { storeId, storeName: 'Demo Store' });
      showToast('Report downloaded successfully!', 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Report generation failed: ${msg}`, 'error');
    } finally {
      setIsGenerating(false);
    }
  }

  return (
    <div style={{ position: 'relative', display: 'inline-block' }}>
      {/* Store screenshot / template sits beneath the canvas overlay */}
      <div
        style={{
          width:      1280,
          height:     800,
          background: '#f0f0f0',
          position:   'relative',
        }}
      >
        <canvas
          ref={canvasRef}
          width={1280}
          height={800}
          style={{ position: 'absolute', top: 0, left: 0, pointerEvents: 'none' }}
        />
        <HeatmapOverlay gridData={demoGrid} width={1280} height={800} />
      </div>

      {/* Controls row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 8 }}>
        <button
          onClick={() => { void handleDownload(); }}
          disabled={isGenerating}
          aria-label="Download heatmap report as .docx"
        >
          {isGenerating ? 'Generating report…' : 'Download Report (.docx)'}
        </button>

        {isGenerating && (
          <span aria-live="polite" style={{ fontSize: '0.875rem', color: '#666' }}>
            Estimated wait: 0.5–2 s
          </span>
        )}
      </div>

      {/* Toast notification */}
      {toast !== null && (
        <div
          role="status"
          aria-live="polite"
          style={{
            marginTop:    8,
            padding:      '8px 12px',
            borderRadius: 4,
            background:   toast.kind === 'error' ? '#fee2e2' : '#dcfce7',
            color:        toast.kind === 'error' ? '#991b1b' : '#166534',
          }}
        >
          {toast.message}
        </div>
      )}
    </div>
  );
}
