/**
 * Heatmap Tracker — standalone webpage data collection
 *
 * Lifecycle:
 *   setupPixel()
 *     → read siteId from window.__heatmapSiteId
 *     → init Wasm engine (viewport dims)
 *     → attach DOM click listener  ──→ onInteraction()
 *     → attach DOM mousemove listener (throttled 100 ms) ──→ onInteraction()
 *     → window.beforeunload ──→ transmitData()
 *
 * Embed snippet (paste into any webpage):
 *   <script>
 *     window.__heatmapSiteId   = 'YOUR_SITE_ID';
 *     window.__heatmapToken    = 'YOUR_COLLECT_TOKEN';
 *     window.__heatmapEndpoint = 'https://your-server.com'; // optional
 *   </script>
 *   <script src="https://your-server.com/tracker.js" async></script>
 */

import init, {
  init_engine,
  record_click,
  record_move,
  get_grid_data,
} from '../../packages/engine-wasm/pkg';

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
 */
export function throttleEvent<E>(
  callback: (event: E) => void,
  limit: number
): (event: E) => void {
  const resolvedLimit = resolveLimit(limit);

  let lastRun = -Infinity;
  let pending: E | null = null;
  let handle: ReturnType<typeof setTimeout> | null = null;

  return function throttled(event: E): void {
    const now = Date.now();
    const remaining = resolvedLimit - (now - lastRun);

    if (remaining <= 0) {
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
        if (handle !== null) {
          clearTimeout(handle);
          handle = null;
        }
      }
    } else {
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

const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const FETCH_TIMEOUT_MS  = 5_000;

// ── UUID v4 ───────────────────────────────────────────────────────────────────

export function isValidUuidV4(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
}

/**
 * Generate a UUID v4. Uses crypto.randomUUID() when available,
 * falls back to a manual implementation for older environments.
 */
function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback: manual RFC 4122 v4 UUID
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ── Interaction event ─────────────────────────────────────────────────────────

export interface InteractionEvent {
  clientX: number;
  clientY: number;
  type: 'click' | 'mousemove';
}

/**
 * Routes a DOM interaction event into the Wasm engine.
 * All Wasm calls are guarded by `wasmReady`; returns silently if not ready.
 */
export function onInteraction(event: InteractionEvent): void {
  if (!wasmReady) return;

  eventCount += 1;

  const x = Math.round(event.clientX);
  const y = Math.round(event.clientY);

  try {
    if (event.type === 'mousemove') {
      record_move(x, y);
    } else {
      record_click(x, y);
    }
  } catch (err) {
    console.error('[heatmap] record error:', err);
  }
}

// ── Session helpers ───────────────────────────────────────────────────────────

function getOrCreateSessionId(): string {
  try {
    const key = '__heatmap_sid';
    let sid = sessionStorage.getItem(key);
    if (!sid || !isValidUuidV4(sid)) {
      sid = generateUuidV4();
      sessionStorage.setItem(key, sid);
    }
    return sid;
  } catch {
    return generateUuidV4();
  }
}

// ── Data transmission ─────────────────────────────────────────────────────────

export async function transmitData(): Promise<void> {
  if (!wasmReady) return;

  // ── 1. Serialise ─────────────────────────────────────────────────────────
  let payload: Uint8Array<ArrayBuffer>;
  try {
    const raw = get_grid_data();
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
  const w = window as unknown as Record<string, unknown>;
  const siteId    = (w.__heatmapSiteId as string | undefined)    ?? 'unknown';
  const baseUrl   = (w.__heatmapEndpoint as string | undefined)  ?? '';
  const token     = (w.__heatmapToken as string | undefined)     ?? '';

  const params = new URLSearchParams({
    siteId,
    sessionId,
    timestamp:      String(timestamp),
    viewportWidth:  String(capturedWidth),
    viewportHeight: String(capturedHeight),
    eventCount:     String(eventCount),
  });

  const endpoint = `${baseUrl}/api/heatmap/collect?${params.toString()}`;

  // ── 4. Primary: fetch with 5-second timeout ───────────────────────────────
  let fetchSucceeded = false;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      await fetch(endpoint, {
        method:    'POST',
        headers:   {
          'Content-Type':  'application/octet-stream',
          ...(token ? { 'Authorization': token } : {}),
        },
        body:      payload,
        keepalive: true,
        signal:    controller.signal,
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
      const blob   = new Blob([payload], { type: 'application/octet-stream' });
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
 * Initialises the heatmap tracker on any webpage.
 *
 * Sequence:
 *   1. Verify window.__heatmapSiteId is set; warn and bail if absent.
 *   2. Detect viewport dimensions.
 *   3. Load + initialise the Wasm engine.
 *   4. Attach throttled DOM click listener.
 *   5. Attach throttled DOM mousemove listener.
 *   6. Register beforeunload beacon.
 */
export async function setupPixel(): Promise<void> {
  const w = typeof window !== 'undefined'
    ? (window as unknown as Record<string, unknown>)
    : null;

  // ── 1. Guard: siteId must be configured ─────────────────────────────────
  if (!w || !w.__heatmapSiteId) {
    console.warn('[heatmap] window.__heatmapSiteId is not set — tracker not initialised');
    return;
  }

  // ── 2. Viewport dimensions ───────────────────────────────────────────────
  capturedWidth  = window.innerWidth  || 1280;
  capturedHeight = window.innerHeight || 800;

  // ── 3. Wasm initialisation ───────────────────────────────────────────────
  wasmReady = false; // reset before each init attempt
  try {
    await init();
    init_engine(capturedWidth, capturedHeight);
    wasmReady = true;
  } catch (err) {
    console.error('[heatmap] Wasm init failed — handlers registered as no-ops:', err);
    // wasmReady stays false; onInteraction / transmitData become no-ops.
  }

  // ── 4. DOM click listener ────────────────────────────────────────────────
  const throttledClick = throttleEvent(
    (e: MouseEvent) => onInteraction({ clientX: e.clientX, clientY: e.clientY, type: 'click' }),
    THROTTLE_CLICK_MS
  );
  document.addEventListener('click', throttledClick as EventListener, { passive: true });

  // ── 5. Throttled mousemove (DOM) ─────────────────────────────────────────
  const throttledMove = throttleEvent(
    (e: MouseEvent) => onInteraction({ clientX: e.clientX, clientY: e.clientY, type: 'mousemove' }),
    THROTTLE_MOVE_MS
  );
  document.addEventListener('mousemove', throttledMove as EventListener, { passive: true });

  // ── 6. Unload beacon ─────────────────────────────────────────────────────
  window.addEventListener('beforeunload', () => {
    void transmitData();
  });
}

// ── Auto-init ─────────────────────────────────────────────────────────────────

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void setupPixel());
  } else {
    void setupPixel();
  }
}
