/**
 * Unit tests for extensions/heatmap-pixel/src/index.ts
 *
 * Coverage areas:
 *   - setupPixel(): Shopify available / unavailable, Wasm success / failure
 *   - onInteraction(): click, move, semantic events, no-op when wasm not ready
 *   - transmitData(): beacon path, fetch fallback, empty payload guard
 *   - throttle(): timing behaviour
 *   - beforeunload listener registration
 */

import {
  setupPixel,
  onInteraction,
  transmitData,
  throttle,
  throttleEvent,
  isValidUuidV4,
  THROTTLE_CLICK_MS,
  THROTTLE_MOVE_MS,
} from '../index';

import init, {
  init_engine,
  record_click,
  record_move,
  get_grid_data,
} from '../../../packages/engine-wasm/pkg';

// ── Type helpers ──────────────────────────────────────────────────────────────

type MockFn = jest.MockedFunction<(...args: unknown[]) => unknown>;

// ── Shared setup ──────────────────────────────────────────────────────────────

/**
 * Expose a mutable `Shopify` global on `globalThis` so tests can swap it in/out.
 */
function setShopifyGlobal(
  value: { subscribe: jest.Mock } | undefined
): void {
  if (value === undefined) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (globalThis as any).Shopify;
  } else {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).Shopify = value;
  }
}

/** Reset all Wasm mocks and module-level state between tests. */
async function resetPixel(): Promise<void> {
  (init as MockFn).mockResolvedValue(undefined);
  (init_engine as MockFn).mockReturnValue(100);
  (record_click as MockFn).mockReturnValue(undefined);
  (record_move as MockFn).mockReturnValue(undefined);
  (get_grid_data as MockFn).mockReturnValue(new Uint8Array([0x48, 0x01, 0x00]));

  jest.clearAllMocks();

  // Re-import to reset module-level `wasmReady` between tests.
  // jest.resetModules() + dynamic import achieves true isolation;
  // here we rely on `setupPixel` re-running init to toggle the flag.
}

// ── throttle ──────────────────────────────────────────────────────────────────

describe('throttle()', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('fires immediately on first call', () => {
    const fn = jest.fn();
    const throttled = throttle(fn, 100);
    throttled();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('drops calls within the throttle window', () => {
    const fn = jest.fn();
    const throttled = throttle(fn, 100);
    throttled();          // fires
    jest.advanceTimersByTime(50);
    throttled();          // dropped
    throttled();          // dropped
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('fires again after the throttle window elapses', () => {
    const fn = jest.fn();
    const throttled = throttle(fn, 100);
    throttled();          // fires
    jest.advanceTimersByTime(100);
    throttled();          // fires again
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('passes arguments through to the wrapped function', () => {
    const fn = jest.fn();
    const throttled = throttle(fn, 100);
    throttled(42, 'hello');
    expect(fn).toHaveBeenCalledWith(42, 'hello');
  });
});

// ── onInteraction ─────────────────────────────────────────────────────────────

describe('onInteraction()', () => {
  // We need wasmReady=true for these tests, achieved by calling setupPixel first.
  const shopifyMock = { subscribe: jest.fn() };

  beforeEach(async () => {
    await resetPixel();
    setShopifyGlobal(shopifyMock);
    await setupPixel();
  });

  afterEach(() => setShopifyGlobal(undefined));

  it('calls record_click for a click event', () => {
    onInteraction({ name: 'click', clientX: 120, clientY: 80 });
    expect(record_click).toHaveBeenCalledWith(120, 80);
    expect(record_move).not.toHaveBeenCalled();
  });

  it('calls record_move for a mousemove event', () => {
    onInteraction({ name: 'mousemove', clientX: 50, clientY: 30 });
    expect(record_move).toHaveBeenCalledWith(50, 30);
    expect(record_click).not.toHaveBeenCalled();
  });

  it('calls record_click for product_view (no coordinates → 0,0)', () => {
    onInteraction({ name: 'product_view' });
    expect(record_click).toHaveBeenCalledWith(0, 0);
  });

  it('calls record_click for collection_view', () => {
    onInteraction({ name: 'collection_view' });
    expect(record_click).toHaveBeenCalledWith(0, 0);
  });

  it('calls record_click for cart_update', () => {
    onInteraction({ name: 'cart_update' });
    expect(record_click).toHaveBeenCalledWith(0, 0);
  });

  it('rounds fractional coordinates', () => {
    onInteraction({ name: 'click', clientX: 10.7, clientY: 20.3 });
    expect(record_click).toHaveBeenCalledWith(11, 20);
  });

  it('is a no-op when wasm not ready (Shopify unavailable scenario)', async () => {
    // Reset module state by re-importing after removing Shopify
    setShopifyGlobal(undefined);
    jest.clearAllMocks();
    // wasmReady is false because setupPixel was never called successfully here
    // We test this by directly calling onInteraction after a fresh module reset.
    // Since module state persists in this test file, simulate via wasm init failure:
    (init as MockFn).mockRejectedValueOnce(new Error('wasm unavailable'));
    const failShopify = { subscribe: jest.fn() };
    setShopifyGlobal(failShopify);
    await setupPixel();           // wasmReady stays false after init failure
    jest.clearAllMocks();

    onInteraction({ name: 'click', clientX: 5, clientY: 5 });
    expect(record_click).not.toHaveBeenCalled();
    setShopifyGlobal(undefined);
  });

  it('logs but does not throw when record_click throws', () => {
    (record_click as MockFn).mockImplementationOnce(() => {
      throw new Error('out of bounds');
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => onInteraction({ name: 'click', clientX: 9999, clientY: 9999 })).not.toThrow();
    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] record error:',
      expect.any(Error)
    );
    consoleSpy.mockRestore();
  });
});

// ── setupPixel — Shopify unavailable ─────────────────────────────────────────

describe('setupPixel() — Shopify unavailable', () => {
  beforeEach(() => {
    setShopifyGlobal(undefined);
    jest.clearAllMocks();
  });

  it('returns without throwing', async () => {
    await expect(setupPixel()).resolves.toBeUndefined();
  });

  it('does not call init_engine', async () => {
    await setupPixel();
    expect(init_engine).not.toHaveBeenCalled();
  });

  it('logs a warning', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await setupPixel();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Shopify global not available')
    );
    warnSpy.mockRestore();
  });

  it('does not attach beforeunload listener', async () => {
    const addSpy = jest.spyOn(window, 'addEventListener');
    await setupPixel();
    const beforeunloadCalls = addSpy.mock.calls.filter(
      ([event]) => event === 'beforeunload'
    );
    expect(beforeunloadCalls).toHaveLength(0);
    addSpy.mockRestore();
  });
});

// ── setupPixel — Shopify available, Wasm succeeds ────────────────────────────

describe('setupPixel() — Shopify available, Wasm succeeds', () => {
  const shopifyMock = { subscribe: jest.fn() };

  beforeEach(async () => {
    await resetPixel();
    setShopifyGlobal(shopifyMock);
  });

  afterEach(() => setShopifyGlobal(undefined));

  it('calls init_engine with window dimensions', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });

    await setupPixel();

    expect(init_engine).toHaveBeenCalledWith(1440, 900);
  });

  it('subscribes to all four Shopify events', async () => {
    await setupPixel();

    const subscribedEvents = shopifyMock.subscribe.mock.calls.map(([name]) => name);
    expect(subscribedEvents).toContain('click');
    expect(subscribedEvents).toContain('product_view');
    expect(subscribedEvents).toContain('collection_view');
    expect(subscribedEvents).toContain('cart_update');
  });

  it('attaches beforeunload listener', async () => {
    const addSpy = jest.spyOn(window, 'addEventListener');
    await setupPixel();

    const registered = addSpy.mock.calls.map(([event]) => event);
    expect(registered).toContain('beforeunload');
    addSpy.mockRestore();
  });

  it('attaches throttled mousemove listener', async () => {
    const addSpy = jest.spyOn(window, 'addEventListener');
    await setupPixel();

    const registered = addSpy.mock.calls.map(([event]) => event);
    expect(registered).toContain('mousemove');
    addSpy.mockRestore();
  });

  it('Shopify subscribe callbacks forward to onInteraction', async () => {
    await setupPixel();

    // Invoke the registered handler for "click"
    const clickHandler = shopifyMock.subscribe.mock.calls.find(
      ([name]) => name === 'click'
    )?.[1] as (e: Record<string, unknown>) => void;

    expect(clickHandler).toBeDefined();
    clickHandler({ clientX: 100, clientY: 200 });

    expect(record_click).toHaveBeenCalledWith(100, 200);
  });
});

// ── setupPixel — Wasm init failure ───────────────────────────────────────────

describe('setupPixel() — Wasm init failure', () => {
  const shopifyMock = { subscribe: jest.fn() };
  let consoleSpy: jest.SpyInstance;

  beforeEach(async () => {
    await resetPixel();
    setShopifyGlobal(shopifyMock);
    consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    (init as MockFn).mockRejectedValue(new Error('wasm load failed'));
  });

  afterEach(() => {
    setShopifyGlobal(undefined);
    consoleSpy.mockRestore();
  });

  it('does not throw', async () => {
    await expect(setupPixel()).resolves.toBeUndefined();
  });

  it('logs the Wasm error', async () => {
    await setupPixel();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('Wasm init failed'),
      expect.any(Error)
    );
  });

  it('still subscribes to Shopify events (handlers registered as no-ops)', async () => {
    await setupPixel();
    const subscribedEvents = shopifyMock.subscribe.mock.calls.map(([name]) => name);
    expect(subscribedEvents).toEqual(
      expect.arrayContaining(['click', 'product_view', 'collection_view', 'cart_update'])
    );
  });

  it('still attaches beforeunload listener', async () => {
    const addSpy = jest.spyOn(window, 'addEventListener');
    await setupPixel();
    const registered = addSpy.mock.calls.map(([event]) => event);
    expect(registered).toContain('beforeunload');
    addSpy.mockRestore();
  });

  it('onInteraction is inactive (record_click not called)', async () => {
    await setupPixel();
    jest.clearAllMocks();   // clear any calls from setupPixel itself

    onInteraction({ name: 'click', clientX: 10, clientY: 10 });
    expect(record_click).not.toHaveBeenCalled();
  });
});

// ── setupPixel — Shopify subscribe throws for one event ──────────────────────

describe('setupPixel() — one Shopify subscribe call throws', () => {
  const shopifyMock = {
    subscribe: jest.fn().mockImplementationOnce(() => {
      throw new Error('subscribe failed');
    }),
  };

  beforeEach(async () => {
    await resetPixel();
    setShopifyGlobal(shopifyMock);
  });

  afterEach(() => setShopifyGlobal(undefined));

  it('does not propagate the subscribe error', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(setupPixel()).resolves.toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('logs the subscribe failure', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await setupPixel();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to subscribe'),
      expect.any(Error)
    );
    consoleSpy.mockRestore();
  });
});

// ── isValidUuidV4 ─────────────────────────────────────────────────────────────

describe('isValidUuidV4()', () => {
  it('accepts a well-formed v4 UUID', () => {
    expect(isValidUuidV4('550e8400-e29b-41d4-a716-446655440000')).toBe(false); // v1 style
    expect(isValidUuidV4('f47ac10b-58cc-4372-a567-0e02b2c3d479')).toBe(true);
  });

  it('accepts all valid variant bits (8, 9, a, b)', () => {
    expect(isValidUuidV4('f47ac10b-58cc-4372-8567-0e02b2c3d479')).toBe(true);
    expect(isValidUuidV4('f47ac10b-58cc-4372-9567-0e02b2c3d479')).toBe(true);
    expect(isValidUuidV4('f47ac10b-58cc-4372-a567-0e02b2c3d479')).toBe(true);
    expect(isValidUuidV4('f47ac10b-58cc-4372-b567-0e02b2c3d479')).toBe(true);
  });

  it('rejects wrong version digit (not 4)', () => {
    expect(isValidUuidV4('f47ac10b-58cc-3372-a567-0e02b2c3d479')).toBe(false);
    expect(isValidUuidV4('f47ac10b-58cc-5372-a567-0e02b2c3d479')).toBe(false);
  });

  it('rejects non-uuid strings', () => {
    expect(isValidUuidV4('')).toBe(false);
    expect(isValidUuidV4('not-a-uuid')).toBe(false);
    expect(isValidUuidV4('no-session')).toBe(false);
    expect(isValidUuidV4('f47ac10b58cc4372a5670e02b2c3d479')).toBe(false); // no dashes
  });

  it('is case-insensitive', () => {
    expect(isValidUuidV4('F47AC10B-58CC-4372-A567-0E02B2C3D479')).toBe(true);
  });
});

// ── transmitData ─────────────────────────────────────────────────────────────

describe('transmitData()', () => {
  const shopifyMock = { subscribe: jest.fn() };

  /** A valid non-empty payload returned by the Wasm mock. */
  const VALID_PAYLOAD = new Uint8Array([0x48, 0x01, 0x00]);

  beforeEach(async () => {
    await resetPixel();
    setShopifyGlobal(shopifyMock);
    await setupPixel();      // wasmReady = true
    jest.clearAllMocks();

    // Reset sendBeacon to a simple truthy mock by default.
    Object.defineProperty(navigator, 'sendBeacon', {
      value: jest.fn().mockReturnValue(true),
      configurable: true,
      writable: true,
    });

    (get_grid_data as MockFn).mockReturnValue(VALID_PAYLOAD);
  });

  afterEach(() => setShopifyGlobal(undefined));

  // ── Primary: fetch ──────────────────────────────────────────────────────

  it('sends a POST to /api/heatmap/collect when fetch succeeds', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await transmitData();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/heatmap/collect');
    expect(opts.method).toBe('POST');
    expect((opts.headers as Record<string, string>)['Content-Type']).toBe(
      'application/octet-stream'
    );
    expect(opts.body).toBeInstanceOf(Uint8Array);
    expect(opts.keepalive).toBe(true);
  });

  it('does NOT call sendBeacon when fetch succeeds', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;
    const beaconMock = navigator.sendBeacon as jest.Mock;

    await transmitData();

    expect(beaconMock).not.toHaveBeenCalled();
  });

  it('includes all required query params in fetch URL', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await transmitData();

    const url = fetchMock.mock.calls[0][0] as string;
    const qs = new URL(url, 'http://x').searchParams;
    expect(qs.get('sessionId')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(qs.get('timestamp')).toMatch(/^\d+$/);
    expect(qs.get('viewportWidth')).toMatch(/^\d+$/);
    expect(qs.get('viewportHeight')).toMatch(/^\d+$/);
    expect(qs.get('eventCount')).toMatch(/^\d+$/);
  });

  it('attaches an AbortSignal (5-second timeout) to the fetch call', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await transmitData();

    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('calls get_grid_data to obtain the payload', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await transmitData();

    expect(get_grid_data).toHaveBeenCalledTimes(1);
  });

  // ── Fallback: sendBeacon ────────────────────────────────────────────────

  it('falls back to sendBeacon when fetch rejects (network error)', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('network error'));
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const beaconMock = navigator.sendBeacon as jest.Mock;

    await transmitData();

    expect(beaconMock).toHaveBeenCalledTimes(1);
    const [url, blob] = beaconMock.mock.calls[0] as [string, Blob];
    expect(url).toContain('/api/heatmap/collect');
    expect(blob).toBeInstanceOf(Blob);
    consoleSpy.mockRestore();
  });

  it('falls back to sendBeacon when fetch times out (AbortError)', async () => {
    jest.useFakeTimers();

    // fetch hangs until abort signal fires
    const fetchMock = jest.fn().mockImplementation((_url: string, opts: RequestInit) => {
      return new Promise<Response>((_res, rej) => {
        opts.signal?.addEventListener('abort', () =>
          rej(Object.assign(new Error('AbortError'), { name: 'AbortError' }))
        );
      });
    });
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const beaconMock = navigator.sendBeacon as jest.Mock;

    const transmitPromise = transmitData();
    jest.advanceTimersByTime(5_000);  // trigger AbortController
    await transmitPromise;

    expect(beaconMock).toHaveBeenCalledTimes(1);
    consoleSpy.mockRestore();
    jest.useRealTimers();
  });

  it('logs fetch failure with context (timestamp, payloadSize, error)', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('gone'));
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await transmitData();

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('fetch failed'),
      expect.objectContaining({
        timestamp: expect.any(Number),
        payloadSize: expect.any(Number),
        error: expect.any(String),
      })
    );
    consoleSpy.mockRestore();
  });

  it('logs and does not throw when sendBeacon also fails', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('offline'));
    global.fetch = fetchMock;
    Object.defineProperty(navigator, 'sendBeacon', {
      value: jest.fn().mockImplementation(() => { throw new Error('beacon error'); }),
      configurable: true,
      writable: true,
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(transmitData()).resolves.toBeUndefined();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('sendBeacon threw'),
      expect.objectContaining({ error: expect.any(String) })
    );
    consoleSpy.mockRestore();
  });

  it('logs when sendBeacon returns false (queue full)', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('offline'));
    global.fetch = fetchMock;
    Object.defineProperty(navigator, 'sendBeacon', {
      value: jest.fn().mockReturnValue(false),
      configurable: true,
      writable: true,
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await transmitData();

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('sendBeacon rejected'),
      expect.objectContaining({ payloadSize: expect.any(Number) })
    );
    consoleSpy.mockRestore();
  });

  // ── Payload guards ──────────────────────────────────────────────────────

  it('skips transmission when get_grid_data returns an empty array', async () => {
    (get_grid_data as MockFn).mockReturnValueOnce(new Uint8Array(0));
    const fetchMock = jest.fn();
    global.fetch = fetchMock;

    await transmitData();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(navigator.sendBeacon).not.toHaveBeenCalled();
  });

  it('discards oversized payload (> 10 MB) and logs error', async () => {
    // Simulate a 10 MB + 1 byte payload without allocating real memory.
    const oversized = { length: 10 * 1024 * 1024 + 1 } as unknown as Uint8Array;
    (get_grid_data as MockFn).mockReturnValueOnce(oversized);
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await transmitData();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(navigator.sendBeacon).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('10 MB'),
      expect.objectContaining({ payloadSize: oversized.length })
    );
    consoleSpy.mockRestore();
  });

  it('does not transmit and logs when get_grid_data throws', async () => {
    (get_grid_data as MockFn).mockImplementationOnce(() => {
      throw new Error('wasm error');
    });
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(transmitData()).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('get_grid_data failed'),
      expect.objectContaining({ timestamp: expect.any(Number), error: expect.any(String) })
    );
    consoleSpy.mockRestore();
  });

  // ── no-op guard ─────────────────────────────────────────────────────────

  it('is a no-op when wasmReady is false', async () => {
    (init as MockFn).mockRejectedValueOnce(new Error('fail'));
    const s2 = { subscribe: jest.fn() };
    setShopifyGlobal(s2);
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await setupPixel();  // wasmReady stays false
    jest.clearAllMocks();
    consoleSpy.mockRestore();

    await transmitData();
    expect(get_grid_data).not.toHaveBeenCalled();
    setShopifyGlobal(undefined);
  });

  // ── Session ID ──────────────────────────────────────────────────────────

  it('generates a valid UUID v4 session ID for the query string', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;
    sessionStorage.clear();

    await transmitData();

    const url = fetchMock.mock.calls[0][0] as string;
    const sid = new URL(url, 'http://x').searchParams.get('sessionId') ?? '';
    expect(isValidUuidV4(sid)).toBe(true);
  });

  it('regenerates session ID when stored value is not a valid UUID v4', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;
    sessionStorage.setItem('__heatmap_sid', 'not-a-valid-uuid');

    await transmitData();

    const url = fetchMock.mock.calls[0][0] as string;
    const sid = new URL(url, 'http').searchParams.get('sessionId') ?? '';
    expect(isValidUuidV4(sid)).toBe(true);
    // Stored value should also be refreshed.
    expect(isValidUuidV4(sessionStorage.getItem('__heatmap_sid') ?? '')).toBe(true);
  });

  it('reuses an existing valid session ID across calls', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;
    const fixed = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    sessionStorage.setItem('__heatmap_sid', fixed);

    await transmitData();
    await transmitData();

    const urls = fetchMock.mock.calls.map(([u]) => u as string);
    const ids = urls.map(u => new URL(u, 'http://x').searchParams.get('sessionId'));
    expect(ids[0]).toBe(fixed);
    expect(ids[1]).toBe(fixed);
  });

  // ── eventCount ──────────────────────────────────────────────────────────

  it('includes eventCount in query params', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await transmitData();

    const url = fetchMock.mock.calls[0][0] as string;
    const qs = new URL(url, 'http://x').searchParams;
    expect(qs.has('eventCount')).toBe(true);
    expect(Number(qs.get('eventCount'))).toBeGreaterThanOrEqual(0);
  });
});

// ── throttleEvent ─────────────────────────────────────────────────────────────

describe('throttleEvent()', () => {
  /** Convenience: a minimal "event" value used throughout these tests. */
  const ev = { clientX: 10, clientY: 20 };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ── Leading-edge behaviour ────────────────────────────────────────────────

  it('executes the callback immediately on the first call', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);
    throttled(ev);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(ev);
  });

  it('passes the event argument to the callback unchanged', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);
    const specific = { clientX: 42, clientY: 99 };
    throttled(specific);
    expect(fn).toHaveBeenCalledWith(specific);
  });

  it('1 click in window → 1 callback with no delay', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, THROTTLE_CLICK_MS);
    throttled(ev);
    // No timers advanced — fires synchronously.
    expect(fn).toHaveBeenCalledTimes(1);
  });

  // ── Trailing-edge behaviour ───────────────────────────────────────────────

  it('pending callback executes after the throttle window', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    throttled(ev);                    // immediate (1)
    jest.advanceTimersByTime(50);
    throttled(ev);                    // queued — should fire at +100ms from t=0
    expect(fn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);     // total: 100 ms elapsed → trailing fires
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('fires the most-recent pending event, not the first queued one', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    const first  = { clientX: 1, clientY: 1 };
    const middle = { clientX: 2, clientY: 2 };
    const last   = { clientX: 3, clientY: 3 };

    throttled(first);   // immediate
    jest.advanceTimersByTime(20);
    throttled(middle);  // queued
    jest.advanceTimersByTime(20);
    throttled(last);    // overwrites `middle`

    jest.advanceTimersByTime(60);     // trailing fires
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenNthCalledWith(2, last);  // last, not middle
  });

  it('does not fire trailing if no events were queued', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    throttled(ev);                    // immediate only, nothing queued
    jest.runAllTimers();              // no timeouts should have been set

    expect(fn).toHaveBeenCalledTimes(1);
  });

  // ── Coalescing / rate-limiting ────────────────────────────────────────────

  /**
   * Rate model for a continuous event stream:
   *   – leading fires at t=0
   *   – trailing fires every `limit` ms thereafter
   *   – N events across K complete windows → K+1 callbacks
   *
   * 100 mousemove events, 5 batches of 20 sent every 10 ms (4 advances):
   *   t=0   → immediate (1)
   *   t=10  → trailing  (2)
   *   t=20  → trailing  (3)
   *   t=30  → trailing  (4)
   *   t=40  → trailing  (5)
   *   [final batch queued but window not advanced → no 6th callback]
   */
  it('100 mousemove events in 50 ms at 10 ms throttle → 5 callbacks', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 10);

    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 20; j++) throttled(ev);
      if (i < 4) jest.advanceTimersByTime(10);
    }

    expect(fn).toHaveBeenCalledTimes(5);
  });

  /**
   * Spec example: "20 mousemove events in 150 ms → 2 callbacks (at 0 ms + 100 ms)"
   * All 20 events arrive as a single burst at t=0; trailing fires at t=100.
   */
  it('20 mousemove events in 150 ms at 100 ms throttle → 2 callbacks (0 ms + 100 ms)', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    // Fire all 20 events at t=0.
    for (let i = 0; i < 20; i++) throttled(ev);

    expect(fn).toHaveBeenCalledTimes(1);            // leading at t=0

    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2);            // trailing at t=100
  });

  it('suppresses intermediate events and only keeps the latest in queue', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    throttled(ev);                                  // immediate
    for (let i = 0; i < 98; i++) throttled(ev);    // 98 events queued + overwritten
    throttled({ clientX: 99, clientY: 99 });        // final pending

    jest.advanceTimersByTime(100);

    // Only 2 total: immediate + 1 trailing (the last event)
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenNthCalledWith(2, { clientX: 99, clientY: 99 });
  });

  // ── Limit validation ──────────────────────────────────────────────────────

  it('limit=10 (minimum boundary) → accepted, no warning', () => {
    const fn = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    throttleEvent(fn, THROTTLE_CLICK_MS);           // THROTTLE_CLICK_MS = 10
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('limit=5000 (maximum boundary) → accepted, no warning', () => {
    const fn = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    throttleEvent(fn, 5000);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('limit=0 → uses 100 ms default and logs warning', () => {
    const fn = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const throttled = throttleEvent(fn, 0);
    throttled(ev);                                  // immediate at t=0
    jest.advanceTimersByTime(50);
    throttled(ev);                                  // queued — fires at t=100 ms (default)
    jest.advanceTimersByTime(50);                   // only 100 ms elapsed, not yet
    expect(fn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);                   // 150 ms total → trailing fires
    expect(fn).toHaveBeenCalledTimes(2);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('below minimum'));
    warnSpy.mockRestore();
  });

  it('limit=9 (just below minimum) → uses 100 ms default and logs warning', () => {
    const fn = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const throttled = throttleEvent(fn, 9);
    throttled(ev);
    jest.advanceTimersByTime(50);
    throttled(ev);                                  // queued for ~100 ms
    jest.advanceTimersByTime(50);
    expect(fn).toHaveBeenCalledTimes(1);            // 100 ms not yet elapsed
    jest.advanceTimersByTime(50);
    expect(fn).toHaveBeenCalledTimes(2);            // trailing fired at ~100 ms

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('below minimum'));
    warnSpy.mockRestore();
  });

  it('limit=6000 (above maximum) → clamps to 5000 ms and logs warning', () => {
    const fn = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const throttled = throttleEvent(fn, 6000);
    throttled(ev);                                  // immediate
    jest.advanceTimersByTime(100);
    throttled(ev);                                  // queued
    jest.advanceTimersByTime(4899);                 // 4999 ms total — trailing not yet
    expect(fn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);                    // 5000 ms → trailing fires
    expect(fn).toHaveBeenCalledTimes(2);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('exceeds maximum'));
    warnSpy.mockRestore();
  });

  // ── Error handling ────────────────────────────────────────────────────────

  it('catches and logs errors thrown by the callback on the leading edge', () => {
    const fn = jest.fn().mockImplementationOnce(() => { throw new Error('boom'); });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const throttled = throttleEvent(fn, 100);
    expect(() => throttled(ev)).not.toThrow();

    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] throttleEvent callback error:',
      expect.any(Error)
    );
    consoleSpy.mockRestore();
  });

  it('catches and logs errors thrown by the trailing callback', () => {
    const fn = jest.fn()
      .mockImplementationOnce(() => { /* immediate — ok */ })
      .mockImplementationOnce(() => { throw new Error('trailing boom'); });

    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const throttled = throttleEvent(fn, 100);
    throttled(ev);                                  // immediate (ok)
    jest.advanceTimersByTime(50);
    throttled(ev);                                  // queue

    expect(() => jest.advanceTimersByTime(50)).not.toThrow();
    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] throttleEvent callback error:',
      expect.any(Error)
    );
    consoleSpy.mockRestore();
  });

  it('cancels a pending timeout when the leading-edge callback throws', () => {
    const fn = jest.fn().mockImplementationOnce(() => { throw new Error('x'); });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const throttled = throttleEvent(fn, 100);
    throttled(ev);                                  // throws → handle cleared

    // Queue another event — because handle was cleared, remaining ≤ 0 at next call.
    jest.advanceTimersByTime(100);
    throttled(ev);                                  // should fire immediately (leading)
    expect(fn).toHaveBeenCalledTimes(2);

    consoleSpy.mockRestore();
  });

  // ── Rapid setup / teardown ────────────────────────────────────────────────

  it('handles rapid creation of multiple independent throttled functions', () => {
    const fn1 = jest.fn();
    const fn2 = jest.fn();
    const t1 = throttleEvent(fn1, 50);
    const t2 = throttleEvent(fn2, 200);

    t1(ev);                                         // fn1 immediate
    t2(ev);                                         // fn2 immediate

    jest.advanceTimersByTime(30);
    t1(ev);                                         // fn1 queued (fires at 50)
    t2(ev);                                         // fn2 queued (fires at 200)

    jest.advanceTimersByTime(20);                   // t=50 → fn1 trailing fires
    expect(fn1).toHaveBeenCalledTimes(2);
    expect(fn2).toHaveBeenCalledTimes(1);           // fn2 still waiting

    jest.advanceTimersByTime(150);                  // t=200 → fn2 trailing fires
    expect(fn2).toHaveBeenCalledTimes(2);
  });

  it('does not share state between separate throttleEvent() instances', () => {
    const fn = jest.fn();
    const t1 = throttleEvent(fn, 100);
    const t2 = throttleEvent(fn, 100);

    t1(ev);                                         // fn: call 1 (via t1)
    t2(ev);                                         // fn: call 2 (via t2, independent)
    expect(fn).toHaveBeenCalledTimes(2);
  });

  // ── Constants ─────────────────────────────────────────────────────────────

  it('THROTTLE_CLICK_MS is 10', () => {
    expect(THROTTLE_CLICK_MS).toBe(10);
  });

  it('THROTTLE_MOVE_MS is 100', () => {
    expect(THROTTLE_MOVE_MS).toBe(100);
  });
});

// ── beforeunload integration ──────────────────────────────────────────────────

describe('beforeunload listener', () => {
  const shopifyMock = { subscribe: jest.fn() };

  beforeEach(async () => {
    await resetPixel();
    setShopifyGlobal(shopifyMock);
  });

  afterEach(() => setShopifyGlobal(undefined));

  it('calls transmitData when beforeunload fires', async () => {
    const beaconMock = jest.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', {
      value: beaconMock,
      configurable: true,
      writable: true,
    });

    await setupPixel();

    // Dispatch the event — our handler should fire sendBeacon.
    window.dispatchEvent(new Event('beforeunload'));

    // sendBeacon is async-ish via the void wrapper; flush microtasks.
    await Promise.resolve();

    expect(get_grid_data).toHaveBeenCalled();
  });
});
