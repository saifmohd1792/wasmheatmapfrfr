/**
 * Integration tests — extensions/heatmap-pixel/__tests__/integration.test.ts
 *
 * End-to-end scenarios through the full pixel lifecycle:
 *   setupPixel() → Wasm init → Shopify event subscription → onInteraction()
 *   → record_click / record_move → transmitData() → fetch / sendBeacon
 *
 * Isolation strategy
 * ------------------
 * jest.resetModules() in the global beforeEach reloads both the pixel module
 * and the Wasm mock on every test. This resets the module-level state
 * (wasmReady, eventCount, capturedWidth, capturedHeight) to its initial values
 * so each test starts from a clean slate.
 *
 * The Wasm mock is required directly from its source path. Because
 * moduleNameMapper maps the Wasm package string to that same file, both the
 * test and src/index.ts share the same mock instance after the module cache is
 * populated — so call assertions on mockRecordClick etc. reflect calls made by
 * the production code.
 */

/* eslint-disable @typescript-eslint/no-require-imports */

// ── Type-only imports (for annotation; runtime values loaded via require) ─────

import type {
  setupPixel as SetupPixelType,
  onInteraction as OnInteractionType,
  transmitData as TransmitDataType,
  throttleEvent as ThrottleEventType,
} from '../src/index';

// ── Shared state (repopulated in global beforeEach) ───────────────────────────

let setupPixel: typeof SetupPixelType;
let onInteraction: typeof OnInteractionType;
let transmitData: typeof TransmitDataType;
let throttleEvent: typeof ThrottleEventType;
let THROTTLE_MOVE_MS: number;

let mockInit: jest.Mock;
let mockInitEngine: jest.Mock;
let mockRecordClick: jest.Mock;
let mockRecordMove: jest.Mock;
let mockGetGridData: jest.Mock;

// ── Shopify helpers ───────────────────────────────────────────────────────────

type ShopifyEventPayload = { clientX?: number; clientY?: number; name?: string };
type ShopifyHandler = (event: ShopifyEventPayload) => void;

interface ShopifyMock {
  subscribe: jest.Mock;
  /** Handlers registered via Shopify.subscribe(), keyed by event name. */
  handlers: Record<string, ShopifyHandler>;
}

let shopify: ShopifyMock;

function createShopifyMock(): ShopifyMock {
  const handlers: Record<string, ShopifyHandler> = {};
  const subscribe = jest.fn((eventName: string, handler: ShopifyHandler) => {
    handlers[eventName] = handler;
  });
  return { subscribe, handlers };
}

function setShopifyGlobal(value: { subscribe: jest.Mock } | undefined): void {
  if (value === undefined) {
    delete (globalThis as Record<string, unknown>).Shopify;
  } else {
    (globalThis as Record<string, unknown>).Shopify = value;
  }
}

// ── Misc helpers ──────────────────────────────────────────────────────────────

/**
 * Flush the microtask queue. Calling this 3× ensures that Promises chained
 * inside transmitData() (including the awaited fetch mock) all resolve before
 * assertions are made.
 */
async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

// ── Global beforeEach / afterEach ─────────────────────────────────────────────

beforeEach(() => {
  // Reset the module registry so wasmReady / eventCount start at zero for
  // every test.
  jest.resetModules();
  jest.clearAllMocks();

  // ── Load a fresh Wasm mock ────────────────────────────────────────────────
  // The moduleNameMapper already points the Wasm pkg import to this file, so
  // both the test and src/index.ts end up using the same module instance.
  const wasm = require('../src/__tests__/__mocks__/engine-wasm') as {
    default: jest.Mock;
    init_engine: jest.Mock;
    record_click: jest.Mock;
    record_move: jest.Mock;
    get_grid_data: jest.Mock;
  };

  mockInit        = wasm.default;
  mockInitEngine  = wasm.init_engine;
  mockRecordClick = wasm.record_click;
  mockRecordMove  = wasm.record_move;
  mockGetGridData = wasm.get_grid_data;

  // Default happy-path behaviours
  mockInit.mockResolvedValue(undefined);
  mockInitEngine.mockReturnValue(100);
  mockRecordClick.mockReturnValue(undefined);
  mockRecordMove.mockReturnValue(undefined);
  mockGetGridData.mockReturnValue(new Uint8Array([0x48, 0x01, 0x00]));

  // ── Load a fresh pixel module ─────────────────────────────────────────────
  const pixel = require('../src/index') as {
    setupPixel: typeof SetupPixelType;
    onInteraction: typeof OnInteractionType;
    transmitData: typeof TransmitDataType;
    throttleEvent: typeof ThrottleEventType;
    THROTTLE_MOVE_MS: number;
  };

  setupPixel       = pixel.setupPixel;
  onInteraction    = pixel.onInteraction;
  transmitData     = pixel.transmitData;
  throttleEvent    = pixel.throttleEvent;
  THROTTLE_MOVE_MS = pixel.THROTTLE_MOVE_MS;

  // ── Shopify global ────────────────────────────────────────────────────────
  shopify = createShopifyMock();
  setShopifyGlobal(shopify);
});

afterEach(() => {
  setShopifyGlobal(undefined);
  jest.useRealTimers();
});

// ══════════════════════════════════════════════════════════════════════════════
// Suite 1 — Pixel setup
// ══════════════════════════════════════════════════════════════════════════════

describe('Pixel setup', () => {
  // ── test_setup_initializes_wasm ───────────────────────────────────────────
  it('test_setup_initializes_wasm: calls init() then init_engine(width, height)', async () => {
    await setupPixel();

    // Both Wasm init steps must have been called exactly once.
    expect(mockInit).toHaveBeenCalledTimes(1);
    expect(mockInitEngine).toHaveBeenCalledTimes(1);

    // init_engine receives the jsdom window dimensions.
    expect(mockInitEngine).toHaveBeenCalledWith(
      window.innerWidth,
      window.innerHeight,
    );
  });

  // ── test_setup_subscribes_to_events ──────────────────────────────────────
  it('test_setup_subscribes_to_events: all four Shopify events subscribed', async () => {
    await setupPixel();

    expect(shopify.subscribe).toHaveBeenCalledTimes(4);

    const subscribed = shopify.subscribe.mock.calls.map(
      (call: unknown[]) => call[0] as string,
    );
    expect(subscribed).toEqual(
      expect.arrayContaining(['click', 'product_view', 'collection_view', 'cart_update']),
    );
  });

  // ── test_setup_handles_missing_shopify ────────────────────────────────────
  it('test_setup_handles_missing_shopify: graceful no-op when Shopify is absent', async () => {
    setShopifyGlobal(undefined);

    // Must not throw or reject.
    await expect(setupPixel()).resolves.toBeUndefined();

    // Wasm must not have been touched.
    expect(mockInit).not.toHaveBeenCalled();
    expect(mockInitEngine).not.toHaveBeenCalled();
  });

  // ── test_setup_schedules_beacon ───────────────────────────────────────────
  it('test_setup_schedules_beacon: beforeunload listener fires transmitData', async () => {
    const mockFetch = jest.fn().mockResolvedValue({ ok: true });
    (global as Record<string, unknown>).fetch = mockFetch;

    await setupPixel();

    window.dispatchEvent(new Event('beforeunload'));

    // Drain the microtask + macrotask queue so the async transmitData chain
    // fully resolves before assertions.
    await flushPromises();

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/heatmap/collect'),
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Suite 2 — Event handling
// ══════════════════════════════════════════════════════════════════════════════

describe('Event handling', () => {
  beforeEach(async () => {
    // Initialise the pixel so wasmReady = true and handlers are captured.
    await setupPixel();
    jest.clearAllMocks(); // zero call counts after init so assertions are clean
  });

  // ── test_click_event_records ──────────────────────────────────────────────
  it('test_click_event_records: Shopify click fires record_click with coordinates', () => {
    shopify.handlers['click']!({ clientX: 320, clientY: 480, name: 'click' });

    expect(mockRecordClick).toHaveBeenCalledTimes(1);
    expect(mockRecordClick).toHaveBeenCalledWith(320, 480);
    expect(mockRecordMove).not.toHaveBeenCalled();
  });

  // ── test_product_view_records_click ──────────────────────────────────────
  it('test_product_view_records_click: semantic event → record_click(0, 0)', () => {
    shopify.handlers['product_view']!({ name: 'product_view' });

    expect(mockRecordClick).toHaveBeenCalledTimes(1);
    expect(mockRecordClick).toHaveBeenCalledWith(0, 0);
    expect(mockRecordMove).not.toHaveBeenCalled();
  });

  // ── test_missing_coordinates_skipped ─────────────────────────────────────
  it('test_missing_coordinates_skipped: absent clientX/Y falls back to (0,0)', () => {
    // The pixel maps undefined coords to 0 via the `?? 0` fallback.
    shopify.handlers['click']!({ name: 'click' }); // no clientX / clientY

    // Event must still be recorded — not silently dropped.
    expect(mockRecordClick).toHaveBeenCalledTimes(1);
    expect(mockRecordClick).toHaveBeenCalledWith(0, 0);
  });

  // ── test_invalid_coordinates_ignored ─────────────────────────────────────
  it('test_invalid_coordinates_ignored: NaN / Infinity coords do not crash', () => {
    // Simulate Wasm rejecting unusual values so the try/catch path is exercised.
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockRecordClick.mockImplementationOnce(() => {
      throw new Error('Wasm: coordinate out of bounds');
    });

    expect(() => {
      onInteraction({ clientX: NaN, clientY: Infinity, name: 'click' });
    }).not.toThrow();

    // The error must be logged but not re-thrown.
    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] record error:',
      expect.any(Error),
    );

    consoleSpy.mockRestore();
  });

  // ── test_wasm_error_not_thrown ────────────────────────────────────────────
  it('test_wasm_error_not_thrown: Wasm throw is caught, logged, not propagated', () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockRecordClick.mockImplementationOnce(() => {
      throw new Error('Wasm engine error');
    });

    expect(() => {
      shopify.handlers['click']!({ clientX: 10, clientY: 20, name: 'click' });
    }).not.toThrow();

    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] record error:',
      expect.any(Error),
    );

    consoleSpy.mockRestore();
  });

  // ── test_multiple_events_sequence ─────────────────────────────────────────
  it('test_multiple_events_sequence: 10 sequential events all recorded', () => {
    const coords = Array.from({ length: 10 }, (_, i) => ({
      clientX: (i + 1) * 10,
      clientY: (i + 1) * 5,
    }));

    for (const { clientX, clientY } of coords) {
      shopify.handlers['click']!({ clientX, clientY, name: 'click' });
    }

    expect(mockRecordClick).toHaveBeenCalledTimes(10);

    coords.forEach(({ clientX, clientY }, idx) => {
      expect(mockRecordClick).toHaveBeenNthCalledWith(idx + 1, clientX, clientY);
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Suite 3 — Throttling
// ══════════════════════════════════════════════════════════════════════════════

describe('Throttling', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  // ── test_mousemove_throttled ──────────────────────────────────────────────
  it('test_mousemove_throttled: 100 rapid moves throttled to far fewer recordings', async () => {
    await setupPixel();
    jest.clearAllMocks();

    // Dispatch 100 mousemove events — all at the same fake timestamp (t = 0).
    // throttleEvent fires the leading edge immediately, then queues the rest.
    for (let i = 0; i < 100; i++) {
      window.dispatchEvent(
        new MouseEvent('mousemove', { clientX: i, clientY: i, bubbles: true }),
      );
    }

    // Before the trailing timeout fires: only the leading-edge call should
    // have reached record_move.
    const countBeforeFlush = mockRecordMove.mock.calls.length;
    expect(countBeforeFlush).toBeGreaterThan(0);
    expect(countBeforeFlush).toBeLessThan(10);

    // Advance past the trailing timeout (THROTTLE_MOVE_MS + buffer).
    jest.advanceTimersByTime(THROTTLE_MOVE_MS + 50);

    // After trailing fires: at most 2 per burst (leading + trailing).
    const totalCount = mockRecordMove.mock.calls.length;
    expect(totalCount).toBeGreaterThan(0);
    expect(totalCount).toBeLessThan(10);

    // Crucially, 100 events were NOT passed through 1-for-1.
    expect(totalCount).toBeLessThan(100);
  });

  // ── test_click_not_throttled ──────────────────────────────────────────────
  it('test_click_not_throttled: every Shopify click fires record_click immediately', async () => {
    await setupPixel();
    jest.clearAllMocks();

    const N = 5;
    for (let i = 0; i < N; i++) {
      // Shopify click callbacks bypass the throttled mousemove listener entirely.
      shopify.handlers['click']!({ clientX: i * 10, clientY: i * 5, name: 'click' });
    }

    // No timer advancement needed — clicks are synchronous and unthrottled.
    expect(mockRecordClick).toHaveBeenCalledTimes(N);
  });

  // ── test_throttle_limit_validation ────────────────────────────────────────
  it('test_throttle_limit_validation: out-of-range limits are clamped with a warning', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const cb = jest.fn();

    // ── Below minimum (< 10 ms) → default 100 ms, warn ─────────────────────
    const throttledFast = throttleEvent(cb, 5);
    throttledFast({ type: 'low' });

    expect(cb).toHaveBeenCalledTimes(1); // still fires (leading edge)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('below minimum'),
    );

    cb.mockClear();
    warnSpy.mockClear();

    // ── Above maximum (> 5000 ms) → 5000 ms, warn ──────────────────────────
    const throttledSlow = throttleEvent(cb, 9999);
    throttledSlow({ type: 'high' });

    expect(cb).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('clamping'),
    );

    warnSpy.mockRestore();
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Suite 4 — Data transmission
// ══════════════════════════════════════════════════════════════════════════════

describe('Data transmission', () => {
  let mockFetch: jest.Mock;
  let mockSendBeacon: jest.Mock;

  beforeEach(async () => {
    mockFetch      = jest.fn().mockResolvedValue({ ok: true });
    mockSendBeacon = jest.fn().mockReturnValue(true);

    // Install mocks on the global objects that transmitData() uses.
    (global as Record<string, unknown>).fetch = mockFetch;
    (global.navigator as unknown as Record<string, unknown>).sendBeacon = mockSendBeacon;

    // Initialise the pixel (wasmReady = true) so transmitData() actually runs.
    await setupPixel();
  });

  // ── test_transmit_posts_to_backend ────────────────────────────────────────
  it('test_transmit_posts_to_backend: POST to /api/heatmap/collect with correct headers', async () => {
    await transmitData();

    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];

    // Endpoint
    expect(url).toContain('/api/heatmap/collect');
    expect(url).toContain('sessionId=');
    expect(url).toContain('timestamp=');
    expect(url).toContain('viewportWidth=');
    expect(url).toContain('viewportHeight=');

    // Method + headers
    expect(options.method).toBe('POST');
    expect(
      (options.headers as Record<string, string>)['Content-Type'],
    ).toBe('application/octet-stream');

    // keepalive keeps the request alive across page navigation
    expect(options.keepalive).toBe(true);

    // Body is the binary payload from get_grid_data()
    expect(options.body).toBeInstanceOf(Uint8Array);

    // sendBeacon must NOT have been used (fetch succeeded)
    expect(mockSendBeacon).not.toHaveBeenCalled();
  });

  // ── test_transmit_fallback_beacon ─────────────────────────────────────────
  it('test_transmit_fallback_beacon: network failure falls back to sendBeacon', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Network offline'));

    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await transmitData();

    // Primary fetch must have been attempted.
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Fallback must use sendBeacon with same endpoint + binary blob.
    expect(mockSendBeacon).toHaveBeenCalledTimes(1);
    const [beaconUrl, beaconBody] = mockSendBeacon.mock.calls[0] as [
      string,
      Blob,
    ];
    expect(beaconUrl).toContain('/api/heatmap/collect');
    expect(beaconBody).toBeInstanceOf(Blob);

    // Fallback error is logged, never thrown.
    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] transmitData: fetch failed — falling back to sendBeacon',
      expect.anything(),
    );

    consoleSpy.mockRestore();
  });

  // ── test_transmit_payload_validation ─────────────────────────────────────
  it('test_transmit_payload_validation: empty and oversized payloads are discarded', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    // ── Case 1: empty payload (length === 0) ───────────────────────────────
    mockGetGridData.mockReturnValueOnce(new Uint8Array(0));
    await transmitData();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockSendBeacon).not.toHaveBeenCalled();

    // ── Case 2: payload exceeds 10 MB ──────────────────────────────────────
    const TEN_MB = 10 * 1024 * 1024;
    mockGetGridData.mockReturnValueOnce(new Uint8Array(TEN_MB + 1));
    await transmitData();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockSendBeacon).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('[heatmap] transmitData: payload exceeds 10 MB limit'),
      expect.anything(),
    );

    // ── Case 3: get_grid_data() itself throws ──────────────────────────────
    mockGetGridData.mockImplementationOnce(() => {
      throw new Error('Wasm serialization error');
    });
    await transmitData();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] transmitData: get_grid_data failed',
      expect.anything(),
    );

    consoleSpy.mockRestore();
  });
});
