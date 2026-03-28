/**
 * Shopify Storefront Pixel — Heatmap data collection
 *
 * Lifecycle:
 *   setupPixel()
 *     → init Wasm engine (viewport dims)
 *     → subscribe to Shopify events  ──→ onInteraction()
 *     → attach DOM mousemove (throttled 100 ms) ──→ onInteraction()
 *     → window.beforeunload ──→ transmitData()
 */

import init, {
  init_engine,
  record_click,
  record_move,
  get_grid_data,
} from '../../../packages/engine-wasm/pkg';

// ── Shopify global type ───────────────────────────────────────────────────────

interface ShopifyPixelEvent {
  /** Present on DOM-sourced click events forwarded through Shopify */
  clientX?: number;
  clientY?: number;
  /** Shopify semantic event name */
  name?: string;
}

interface ShopifyGlobal {
  subscribe(
    event: string,
    handler: (event: ShopifyPixelEvent) => void
  ): void;
}

declare const Shopify: ShopifyGlobal | undefined;

// ── Module-level state ────────────────────────────────────────────────────────

/** True once init_engine() has returned successfully. */
let wasmReady = false;

/** Viewport dimensions captured at init time; used in transmitData query params. */
let capturedWidth = 0;
let capturedHeight = 0;

/** Total events routed through onInteraction() since pixel init. */
let eventCount = 0;

// ── Throttle helper (leading-edge, drop) ─────────────────────────────────────

/**
 * Returns a throttled wrapper that fires `fn` at most once per `limitMs`.
 * Leading-edge only: the first call fires immediately; subsequent calls within
 * the window are dropped entirely (no trailing execution).
 */
export function throttle<T extends (...args: Parameters<T>) => void>(
  fn: T,
  limitMs: number
): T {
  let lastCall = 0;
  return ((...args: Parameters<T>) => {
    const now = Date.now();
    if (now - lastCall >= limitMs) {
      lastCall = now;
      fn(...args);
    }
  }) as T;
}

// ── throttleEvent — leading + coalescing trailing ─────────────────────────────

/**
 * Default throttle window for click events (ms).
 * Clicks are low-frequency but benefit from a small dedup window.
 */
export const THROTTLE_CLICK_MS = 10;

/**
 * Default throttle window for mousemove events (ms).
 * Moves can fire at 60–120 Hz; 100 ms reduces callbacks ~10×.
 */
export const THROTTLE_MOVE_MS = 100;

/** Minimum accepted throttle limit (ms). */
const THROTTLE_MIN_MS = 10;

/** Maximum accepted throttle limit (ms). */
const THROTTLE_MAX_MS = 5000;

/** Fallback used when the supplied limit is out of range. */
const THROTTLE_DEFAULT_MS = 100;

/**
 * Validates `limit` and returns the effective window duration.
 *
 * | Input            | Effective limit | Side-effect           |
 * |------------------|-----------------|-----------------------|
 * | limit < 10       | 100 ms          | console.warn          |
 * | 10 ≤ limit ≤ 5000| limit           | —                     |
 * | limit > 5000     | 5000 ms         | console.warn          |
 */
function resolveLimit(limit: number): number {
  if (limit < THROTTLE_MIN_MS) {
    console.warn(
      `[heatmap] throttleEvent: limit ${limit} ms is below minimum ${THROTTLE_MIN_MS} ms — using default ${THROTTLE_DEFAULT_MS} ms`
    );
    return THROTTLE_DEFAULT_MS;
  }
  if (limit > THROTTLE_MAX_MS) {
    console.warn(
      `[heatmap] throttleEvent: limit ${limit} ms exceeds maximum ${THROTTLE_MAX_MS} ms — clamping to ${THROTTLE_MAX_MS} ms`
    );
    return THROTTLE_MAX_MS;
  }
  return limit;
}

/**
 * Returns a throttled event handler with **coalescing trailing execution**.
 *
 * Semantics
 * ---------
 * • **Leading edge** — the very first call (or the first call after the window
 *   resets) executes immediately.
 * • **Coalescing** — subsequent calls within the same `limit`-ms window replace
 *   the single pending slot; only the *most recent* event is retained.
 * • **Trailing edge** — after the window elapses a `setTimeout` fires and
 *   executes the queued (most recent) event, if any.
 *
 * This means N events in one window produce **at most 2 callbacks**:
 * one at window-open and one at window-close. For a continuous stream of
 * events the effective rate is `1 callback per limit ms`.
 *
 * Error handling
 * --------------
 * If `callback` throws the error is caught, logged via `console.error`, and
 * the pending timeout is cancelled so no further callbacks fire for that burst.
 *
 * Defaults (document-level reference)
 * ------------------------------------
 * • click  → `THROTTLE_CLICK_MS` (10 ms)
 * • move   → `THROTTLE_MOVE_MS`  (100 ms)
 *
 * @param callback  Event handler. Signature: `(event: E) => void`.
 * @param limit     Throttle window in ms. Range [10, 5000].
 *                  Out-of-range values are corrected with a console warning.
 */
export function throttleEvent<E>(
  callback: (event: E) => void,
  limit: number
): (event: E) => void {
  const resolvedLimit = resolveLimit(limit);

  // Initialised to -Infinity so the first call always satisfies `remaining ≤ 0`.
  let lastRun = -Infinity;
  let pending: E | null = null;
  let handle: ReturnType<typeof setTimeout> | null = null;

  return function throttled(event: E): void {
    const now = Date.now();
    const remaining = resolvedLimit - (now - lastRun);

    if (remaining <= 0) {
      // ── Leading edge: window has elapsed, execute immediately ─────────────
      if (handle !== null) {
        clearTimeout(handle);
        handle = null;
      }
      pending = null;
      lastRun = now;
      try {
        callback(event);
      } catch (err) {
        console.error('[heatmap] throttleEvent callback error:', err);
        // Cancel any previously scheduled trailing call on error.
        if (handle !== null) {
          clearTimeout(handle);
          handle = null;
        }
      }
    } else {
      // ── Inside window: queue this event, replacing any prior pending ──────
      pending = event;
      if (handle !== null) clearTimeout(handle);

      handle = setTimeout(() => {
        handle = null;
        const queued = pending;
        pending = null;
        lastRun = Date.now();

        if (queued !== null) {
          try {
            callback(queued);
          } catch (err) {
            console.error('[heatmap] throttleEvent callback error:', err);
            if (handle !== null) {
              clearTimeout(handle);
              handle = null;
            }
          }
        }
      }, remaining);
    }
  };
}

// ── Transmission constants ────────────────────────────────────────────────────

/** Maximum compressed grid payload the collect endpoint will accept. */
const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

/** Hard timeout for the primary fetch request (ms). */
const FETCH_TIMEOUT_MS = 5_000;

// ── UUID v4 ───────────────────────────────────────────────────────────────────

/**
 * Validates that `s` is a well-formed UUID v4.
 * Exported so tests can assert validation behaviour directly.
 */
export function isValidUuidV4(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
}

// ── Universal event handler ───────────────────────────────────────────────────

/**
 * Routes every subscribed Shopify / DOM event into the Wasm engine.
 *
 * - Click events  → record_click(x, y)
 * - Move events   → record_move(x, y)
 * - Semantic events (product_view, etc.) are acknowledged but carry no
 *   coordinate, so they are recorded as a click at (0, 0) to register
 *   that an interaction occurred on this page.
 *
 * All Wasm calls are guarded by `wasmReady`; if the engine failed to
 * initialise the function returns silently (no-op fallback).
 */
export function onInteraction(event: ShopifyPixelEvent): void {
  if (!wasmReady) return;

  eventCount += 1;

  const name = event.name ?? '';
  const x = Math.round(event.clientX ?? 0);
  const y = Math.round(event.clientY ?? 0);

  try {
    if (name === 'mousemove') {
      record_move(x, y);
    } else {
      // Covers "click" and all semantic events (product_view, etc.)
      record_click(x, y);
    }
  } catch (err) {
    // Wasm may throw for out-of-bounds coordinates — log and continue.
    console.error('[heatmap] record error:', err);
  }
}

// ── Session helpers ───────────────────────────────────────────────────────────

/**
 * Returns the current session UUID v4, creating and persisting a fresh one
 * if none exists or the stored value fails validation.
 *
 * Storage key: `__heatmap_sid` in `sessionStorage`.
 * Falls back to an in-memory UUID when `sessionStorage` is unavailable.
 */
function getOrCreateSessionId(): string {
  try {
    const key = '__heatmap_sid';
    let sid = sessionStorage.getItem(key);
    if (!sid || !isValidUuidV4(sid)) {
      sid = crypto.randomUUID();
      sessionStorage.setItem(key, sid);
    }
    return sid;
  } catch {
    // sessionStorage blocked (private browsing, etc.) — use an ephemeral ID.
    return crypto.randomUUID?.() ?? 'no-session';
  }
}

// ── Data transmission ─────────────────────────────────────────────────────────

/**
 * Serialises the current grid and transmits it to the collection endpoint.
 *
 * Transmission sequence
 * ---------------------
 * 1. Guard: wasmReady must be true; empty / oversized payloads are discarded.
 * 2. **Primary** — `fetch` POST with `Content-Type: application/octet-stream`
 *    and a 5-second `AbortController` timeout.  `keepalive: true` keeps the
 *    request alive during page navigation / unload.
 * 3. **Fallback** — if `fetch` throws (network error, timeout, offline), the
 *    same payload is handed to `navigator.sendBeacon`, which the browser queues
 *    reliably across page boundaries.
 *
 * Request metadata (query params)
 * --------------------------------
 * `storeId`, `sessionId` (UUID v4), `timestamp` (ms epoch), `viewportWidth`,
 * `viewportHeight`, `eventCount` (total events since pixel init).
 *
 * Called via `void transmitData()` in the `beforeunload` handler — must never
 * throw or block the page close.
 */
export async function transmitData(): Promise<void> {
  if (!wasmReady) return;

  // ── 1. Serialise ─────────────────────────────────────────────────────────
  let payload: Uint8Array<ArrayBuffer>;
  try {
    const raw = get_grid_data();
    // Wasm may return a Uint8Array backed by a SharedArrayBuffer on some runtimes.
    // Normalise to a plain ArrayBuffer so fetch/Blob accept it without type errors.
    payload = raw.buffer instanceof ArrayBuffer
      ? (raw as unknown as Uint8Array<ArrayBuffer>)
      : new Uint8Array(Array.from(raw)) as Uint8Array<ArrayBuffer>;
  } catch (err) {
    console.error('[heatmap] transmitData: get_grid_data failed', {
      timestamp: Date.now(),
      error: String(err),
    });
    return;
  }

  if (payload.length === 0) return;

  // ── 2. Size guard ─────────────────────────────────────────────────────────
  if (payload.length > MAX_PAYLOAD_BYTES) {
    console.error('[heatmap] transmitData: payload exceeds 10 MB limit — discarding', {
      timestamp: Date.now(),
      payloadSize: payload.length,
    });
    return;
  }

  // ── 3. Build endpoint ─────────────────────────────────────────────────────
  const sessionId = getOrCreateSessionId();
  const timestamp = Date.now();
  const storeId =
    (typeof window !== 'undefined'
      ? (window as unknown as Record<string, unknown>).__heatmapStoreId as string | undefined
      : undefined) ?? 'unknown';

  const params = new URLSearchParams({
    storeId,
    sessionId,
    timestamp: String(timestamp),
    viewportWidth: String(capturedWidth),
    viewportHeight: String(capturedHeight),
    eventCount: String(eventCount),
  });

  const endpoint = `/api/heatmap/collect?${params.toString()}`;

  // ── 4. Primary: fetch with 5-second timeout ───────────────────────────────
  let fetchSucceeded = false;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: payload,
        keepalive: true,
        signal: controller.signal,
      });
      fetchSucceeded = true;
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (err) {
    console.error('[heatmap] transmitData: fetch failed — falling back to sendBeacon', {
      timestamp,
      payloadSize: payload.length,
      error: String(err),
    });
  }

  if (fetchSucceeded) return;

  // ── 5. Fallback: sendBeacon ───────────────────────────────────────────────
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const blob = new Blob([payload], { type: 'application/octet-stream' });
      const queued = navigator.sendBeacon(endpoint, blob);
      if (!queued) {
        console.error('[heatmap] transmitData: sendBeacon rejected (queue full or not in unload context)', {
          timestamp,
          payloadSize: payload.length,
        });
      }
    } catch (err) {
      console.error('[heatmap] transmitData: sendBeacon threw', {
        timestamp,
        payloadSize: payload.length,
        error: String(err),
      });
    }
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────

/**
 * Initialises the heatmap pixel.
 *
 * Sequence:
 *   1. Verify Shopify global is present; bail out gracefully if not.
 *   2. Detect viewport dimensions.
 *   3. Load + initialise the Wasm engine.
 *      • On failure: log error, mark wasmReady=false so all handlers become
 *        no-ops, but continue to subscribe (keeps event overhead minimal and
 *        avoids runtime errors in the storefront).
 *   4. Subscribe to Shopify events (each wrapped in try/catch).
 *   5. Attach throttled DOM mousemove listener.
 *   6. Register beforeunload beacon.
 */
export async function setupPixel(): Promise<void> {
  // ── 1. Guard: Shopify global must exist ──────────────────────────────────
  if (typeof Shopify === 'undefined' || typeof Shopify.subscribe !== 'function') {
    console.warn('[heatmap] Shopify global not available — pixel not initialised');
    return;
  }

  // ── 2. Viewport dimensions ───────────────────────────────────────────────
  const viewportWidth =
    typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportHeight =
    typeof window !== 'undefined' ? window.innerHeight : 800;

  capturedWidth = viewportWidth;
  capturedHeight = viewportHeight;

  // ── 3. Wasm initialisation ───────────────────────────────────────────────
  try {
    await init();
    init_engine(viewportWidth, viewportHeight);
    wasmReady = true;
  } catch (err) {
    console.error('[heatmap] Wasm init failed — handlers registered as no-ops:', err);
    // wasmReady stays false; onInteraction / transmitData become no-ops.
  }

  // ── 4. Shopify event subscriptions ──────────────────────────────────────
  const shopifyEvents = [
    'click',
    'product_view',
    'collection_view',
    'cart_update',
  ] as const;

  for (const eventName of shopifyEvents) {
    try {
      Shopify.subscribe(eventName, (event: ShopifyPixelEvent) => {
        onInteraction({ ...event, name: eventName });
      });
    } catch (err) {
      console.error(`[heatmap] Failed to subscribe to "${eventName}":`, err);
    }
  }

  // ── 5. Throttled mousemove (DOM) ─────────────────────────────────────────
  // throttleEvent (trailing coalesce) ensures the *last* position in each
  // 100 ms window is recorded rather than silently dropping it.
  if (typeof window !== 'undefined') {
    const throttledMove = throttleEvent(
      (e: MouseEvent) => onInteraction({ clientX: e.clientX, clientY: e.clientY, name: 'mousemove' }),
      THROTTLE_MOVE_MS
    );
    window.addEventListener('mousemove', throttledMove, { passive: true });
  }

  // ── 6. Unload beacon ─────────────────────────────────────────────────────
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => {
      void transmitData();
    });
  }
}
