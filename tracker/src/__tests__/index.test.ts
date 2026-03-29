/**
 * Unit tests for tracker/src/index.ts
 *
 * Coverage areas:
 *   - setupPixel(): siteId guard, Wasm success / failure, DOM listeners
 *   - onInteraction(): click, mousemove, no-op when wasm not ready
 *   - transmitData(): beacon path, fetch fallback, empty payload guard
 *   - throttle(): timing behaviour
 *   - throttleEvent(): leading/trailing/coalescing behaviour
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

type MockFn = jest.Mock;

// ── Shared setup ──────────────────────────────────────────────────────────────

function setSiteId(id: string | undefined): void {
  if (id === undefined) {
    delete (window as unknown as Record<string, unknown>).__heatmapSiteId;
  } else {
    (window as unknown as Record<string, unknown>).__heatmapSiteId = id;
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

  // Re-call setupPixel with a valid siteId to ensure wasmReady=true.
  setSiteId('test-site');
  await setupPixel();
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
  beforeEach(async () => {
    await resetPixel();
    setSiteId('test-site');
    await setupPixel();
  });

  afterEach(() => setSiteId(undefined));

  it('calls record_click for a click event', () => {
    onInteraction({ type: 'click', clientX: 120, clientY: 80 });
    expect(record_click).toHaveBeenCalledWith(120, 80);
    expect(record_move).not.toHaveBeenCalled();
  });

  it('calls record_move for a mousemove event', () => {
    onInteraction({ type: 'mousemove', clientX: 50, clientY: 30 });
    expect(record_move).toHaveBeenCalledWith(50, 30);
    expect(record_click).not.toHaveBeenCalled();
  });

  it('rounds fractional coordinates', () => {
    onInteraction({ type: 'click', clientX: 10.7, clientY: 20.3 });
    expect(record_click).toHaveBeenCalledWith(11, 20);
  });

  it('is a no-op when wasm not ready (init failure scenario)', async () => {
    (init as MockFn).mockRejectedValueOnce(new Error('wasm unavailable'));
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    setSiteId('test-site');
    await setupPixel();           // wasmReady stays false after init failure
    jest.clearAllMocks();
    consoleSpy.mockRestore();

    onInteraction({ type: 'click', clientX: 5, clientY: 5 });
    expect(record_click).not.toHaveBeenCalled();
    setSiteId(undefined);
  });

  it('catches and logs errors from record_click without rethrowing', () => {
    (record_click as MockFn).mockImplementationOnce(() => {
      throw new Error('wasm bounds error');
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => onInteraction({ type: 'click', clientX: 1, clientY: 2 })).not.toThrow();
    expect(consoleSpy).toHaveBeenCalledWith('[heatmap] record error:', expect.any(Error));

    consoleSpy.mockRestore();
  });
});

// ── setupPixel() — siteId guard ───────────────────────────────────────────────

describe('setupPixel() — siteId not set', () => {
  beforeEach(() => {
    setSiteId(undefined);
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
      expect.stringContaining('__heatmapSiteId is not set')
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

// ── setupPixel() — siteId set, Wasm succeeds ─────────────────────────────────

describe('setupPixel() — siteId set, Wasm succeeds', () => {
  beforeEach(async () => {
    await resetPixel();
    setSiteId('my-site');
  });

  afterEach(() => setSiteId(undefined));

  it('calls init_engine with window dimensions', async () => {
    Object.defineProperty(window, 'innerWidth',  { value: 1440, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900,  configurable: true });
    await setupPixel();
    expect(init_engine).toHaveBeenCalledWith(1440, 900);
  });

  it('attaches DOM click listener', async () => {
    const addSpy = jest.spyOn(document, 'addEventListener');
    await setupPixel();
    const registered = addSpy.mock.calls.map(([event]) => event);
    expect(registered).toContain('click');
    addSpy.mockRestore();
  });

  it('attaches DOM mousemove listener', async () => {
    const addSpy = jest.spyOn(document, 'addEventListener');
    await setupPixel();
    const registered = addSpy.mock.calls.map(([event]) => event);
    expect(registered).toContain('mousemove');
    addSpy.mockRestore();
  });

  it('attaches beforeunload listener', async () => {
    const addSpy = jest.spyOn(window, 'addEventListener');
    await setupPixel();
    const registered = addSpy.mock.calls.map(([event]) => event);
    expect(registered).toContain('beforeunload');
    addSpy.mockRestore();
  });

  it('DOM click events forward to record_click', async () => {
    await setupPixel();
    jest.clearAllMocks();
    document.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 200 }));
    expect(record_click).toHaveBeenCalledWith(100, 200);
  });

  it('DOM mousemove events forward to record_move', async () => {
    jest.useFakeTimers();
    await setupPixel();
    jest.clearAllMocks();
    document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 50, clientY: 75 }));
    expect(record_move).toHaveBeenCalledWith(50, 75);
    jest.useRealTimers();
  });
});

// ── setupPixel() — Wasm init failure ─────────────────────────────────────────

describe('setupPixel() — Wasm init failure', () => {
  let consoleSpy: jest.SpyInstance;

  beforeEach(async () => {
    await resetPixel();
    setSiteId('my-site');
    consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    (init as MockFn).mockRejectedValue(new Error('wasm load failed'));
  });

  afterEach(() => {
    setSiteId(undefined);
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

  it('still attaches beforeunload listener', async () => {
    const addSpy = jest.spyOn(window, 'addEventListener');
    await setupPixel();
    const registered = addSpy.mock.calls.map(([event]) => event);
    expect(registered).toContain('beforeunload');
    addSpy.mockRestore();
  });

  it('still attaches DOM click listener', async () => {
    const addSpy = jest.spyOn(document, 'addEventListener');
    await setupPixel();
    const registered = addSpy.mock.calls.map(([event]) => event);
    expect(registered).toContain('click');
    addSpy.mockRestore();
  });

  it('onInteraction is inactive (record_click not called)', async () => {
    await setupPixel();
    jest.clearAllMocks();
    onInteraction({ type: 'click', clientX: 10, clientY: 10 });
    expect(record_click).not.toHaveBeenCalled();
  });
});

// ── isValidUuidV4 ─────────────────────────────────────────────────────────────

describe('isValidUuidV4()', () => {
  it('accepts a well-formed v4 UUID', () => {
    expect(isValidUuidV4('c9bf9e57-1685-11ee-be56-0242ac120002')).toBe(false); // v1 UUID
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
    expect(isValidUuidV4('f47ac10b58cc4372a5670e02b2c3d479')).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(isValidUuidV4('F47AC10B-58CC-4372-A567-0E02B2C3D479')).toBe(true);
  });
});

// ── transmitData ─────────────────────────────────────────────────────────────

describe('transmitData()', () => {
  const VALID_PAYLOAD = new Uint8Array([0x48, 0x01, 0x00]);

  beforeEach(async () => {
    await resetPixel();
    setSiteId('test-site');
    await setupPixel();      // wasmReady = true
    jest.clearAllMocks();

    Object.defineProperty(navigator, 'sendBeacon', {
      value: jest.fn().mockReturnValue(true),
      configurable: true,
      writable: true,
    });

    (get_grid_data as MockFn).mockReturnValue(VALID_PAYLOAD);
  });

  afterEach(() => setSiteId(undefined));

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
    expect(qs.has('siteId')).toBe(true);
    expect(qs.has('sessionId')).toBe(true);
    expect(qs.has('timestamp')).toBe(true);
    expect(qs.has('viewportWidth')).toBe(true);
    expect(qs.has('viewportHeight')).toBe(true);
    expect(qs.has('eventCount')).toBe(true);
  });

  it('attaches AbortController signal (5-second timeout)', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await transmitData();

    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(opts.signal).toBeDefined();
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('calls get_grid_data to obtain the payload', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;

    await transmitData();

    expect(get_grid_data).toHaveBeenCalledTimes(1);
  });

  // ── Fallback: sendBeacon ────────────────────────────────────────────────

  it('falls back to sendBeacon on network error', async () => {
    const fetchMock = jest.fn().mockRejectedValueOnce(new Error('Network offline'));
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await transmitData();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(navigator.sendBeacon as jest.Mock).toHaveBeenCalledTimes(1);
    const [beaconUrl, beaconBody] = (navigator.sendBeacon as jest.Mock).mock.calls[0] as [string, Blob];
    expect(beaconUrl).toContain('/api/heatmap/collect');
    expect(beaconBody).toBeInstanceOf(Blob);

    consoleSpy.mockRestore();
  });

  it('falls back to sendBeacon on fetch timeout (AbortError)', async () => {
    const abortErr = new DOMException('The operation was aborted', 'AbortError');
    const fetchMock = jest.fn().mockRejectedValueOnce(abortErr);
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await transmitData();

    expect(navigator.sendBeacon as jest.Mock).toHaveBeenCalledTimes(1);
    consoleSpy.mockRestore();
  });

  it('logs fetch failure with context', async () => {
    const fetchMock = jest.fn().mockRejectedValueOnce(new Error('offline'));
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await transmitData();

    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] transmitData: fetch failed — falling back to sendBeacon',
      expect.anything()
    );
    consoleSpy.mockRestore();
  });

  it('logs and does not throw when sendBeacon throws', async () => {
    const fetchMock = jest.fn().mockRejectedValueOnce(new Error('offline'));
    global.fetch = fetchMock;
    Object.defineProperty(navigator, 'sendBeacon', {
      value: jest.fn().mockImplementation(() => { throw new Error('beacon failed'); }),
      configurable: true,
      writable: true,
    });
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(transmitData()).resolves.toBeUndefined();
    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] transmitData: sendBeacon threw',
      expect.anything()
    );
    consoleSpy.mockRestore();
  });

  it('logs when sendBeacon returns false (queue full)', async () => {
    const fetchMock = jest.fn().mockRejectedValueOnce(new Error('offline'));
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
      expect.anything()
    );
    consoleSpy.mockRestore();
  });

  // ── Payload guards ──────────────────────────────────────────────────────

  it('skips transmission when get_grid_data returns empty array', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    (get_grid_data as MockFn).mockReturnValueOnce(new Uint8Array(0));

    await transmitData();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(navigator.sendBeacon as jest.Mock).not.toHaveBeenCalled();
  });

  it('discards oversized payload (> 10 MB) and logs error', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const TEN_MB = 10 * 1024 * 1024;
    (get_grid_data as MockFn).mockReturnValueOnce(new Uint8Array(TEN_MB + 1));

    await transmitData();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('[heatmap] transmitData: payload exceeds 10 MB limit'),
      expect.anything()
    );
    consoleSpy.mockRestore();
  });

  it('does not transmit and logs when get_grid_data throws', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    (get_grid_data as MockFn).mockImplementationOnce(() => {
      throw new Error('wasm serialization error');
    });

    await expect(transmitData()).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] transmitData: get_grid_data failed',
      expect.objectContaining({ timestamp: expect.any(Number), error: expect.any(String) })
    );
    consoleSpy.mockRestore();
  });

  // ── no-op guard ─────────────────────────────────────────────────────────

  it('is a no-op when wasmReady is false', async () => {
    // Force wasmReady=false by running setupPixel with failing init
    (init as MockFn).mockRejectedValueOnce(new Error('fail'));
    setSiteId('test-site');
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await setupPixel();  // wasmReady stays false (source resets it to false first)
    jest.clearAllMocks();
    consoleSpy.mockRestore();

    await transmitData();
    expect(get_grid_data).not.toHaveBeenCalled();
    setSiteId(undefined);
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
    const sid = new URL(url, 'http://x').searchParams.get('sessionId') ?? '';
    expect(isValidUuidV4(sid)).toBe(true);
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
    const ids  = urls.map(u => new URL(u, 'http://x').searchParams.get('sessionId'));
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
    expect(fn).toHaveBeenCalledTimes(1);
  });

  // ── Trailing-edge behaviour ───────────────────────────────────────────────

  it('pending callback executes after the throttle window', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    throttled(ev);                    // immediate (1)
    jest.advanceTimersByTime(50);
    throttled(ev);                    // queued — remaining=50ms → fires at t=100ms
    expect(fn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);     // total: 100ms → trailing fires
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('fires the most-recent pending event, not the first queued one', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    const first  = { clientX: 1, clientY: 1 };
    const middle = { clientX: 2, clientY: 2 };
    const last   = { clientX: 3, clientY: 3 };

    throttled(first);    // immediate
    jest.advanceTimersByTime(20);
    throttled(middle);   // queued
    jest.advanceTimersByTime(20);
    throttled(last);     // overwrites middle

    jest.advanceTimersByTime(60);    // trailing fires
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenNthCalledWith(2, last);
  });

  it('does not fire trailing if no events were queued', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    throttled(ev);          // immediate only, nothing queued
    jest.runAllTimers();    // no timeouts should have been set

    expect(fn).toHaveBeenCalledTimes(1);
  });

  // ── Coalescing / rate-limiting ────────────────────────────────────────────

  it('100 mousemove events in 50 ms at 10 ms throttle → 5 callbacks', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 10);

    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 20; j++) throttled(ev);
      if (i < 4) jest.advanceTimersByTime(10);
    }

    expect(fn).toHaveBeenCalledTimes(5);
  });

  it('20 mousemove events in 150 ms at 100 ms throttle → 2 callbacks (0 ms + 100 ms)', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    for (let i = 0; i < 20; i++) throttled(ev);

    expect(fn).toHaveBeenCalledTimes(1);   // leading at t=0

    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2);   // trailing at t=100
  });

  it('suppresses intermediate events and only keeps the latest in queue', () => {
    const fn = jest.fn();
    const throttled = throttleEvent(fn, 100);

    throttled(ev);
    for (let i = 0; i < 98; i++) throttled(ev);
    throttled({ clientX: 99, clientY: 99 });

    jest.advanceTimersByTime(100);

    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenNthCalledWith(2, { clientX: 99, clientY: 99 });
  });

  // ── Limit validation ──────────────────────────────────────────────────────

  it('limit=10 (minimum boundary) → accepted, no warning', () => {
    const fn = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    throttleEvent(fn, THROTTLE_CLICK_MS);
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

    const throttled = throttleEvent(fn, 0); // resolvedLimit = 100ms
    throttled(ev);                 // immediate at t=0 (count=1)
    jest.advanceTimersByTime(50);  // t=50ms
    throttled(ev);                 // queued: remaining=50ms → fires at t=100ms
    expect(fn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);  // t=100ms: trailing fires (count=2)
    expect(fn).toHaveBeenCalledTimes(2);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('below minimum'));
    warnSpy.mockRestore();
  });

  it('limit=9 (just below minimum) → uses 100 ms default and logs warning', () => {
    const fn = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const throttled = throttleEvent(fn, 9); // resolvedLimit = 100ms
    throttled(ev);                 // immediate at t=0 (count=1)
    jest.advanceTimersByTime(50);  // t=50ms
    throttled(ev);                 // queued: remaining=50ms → fires at t=100ms
    expect(fn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(50);  // t=100ms: trailing fires (count=2)
    expect(fn).toHaveBeenCalledTimes(2);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('below minimum'));
    warnSpy.mockRestore();
  });

  it('limit=6000 (above maximum) → clamps to 5000 ms and logs warning', () => {
    const fn = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const throttled = throttleEvent(fn, 6000); // resolvedLimit = 5000ms
    throttled(ev);                       // immediate
    jest.advanceTimersByTime(100);
    throttled(ev);                       // queued: remaining=4900ms → fires at t=5000ms
    jest.advanceTimersByTime(4899);      // t=4999ms — trailing not yet
    expect(fn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);         // t=5000ms → trailing fires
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
    throttled(ev);                    // immediate (ok)
    jest.advanceTimersByTime(50);
    throttled(ev);                    // queue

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
    throttled(ev);                    // throws → handle cleared

    jest.advanceTimersByTime(100);
    throttled(ev);                    // should fire immediately (leading)
    expect(fn).toHaveBeenCalledTimes(2);

    consoleSpy.mockRestore();
  });

  // ── Rapid setup / teardown ────────────────────────────────────────────────

  it('handles rapid creation of multiple independent throttled functions', () => {
    const fn1 = jest.fn();
    const fn2 = jest.fn();
    const t1 = throttleEvent(fn1, 50);
    const t2 = throttleEvent(fn2, 200);

    t1(ev);                           // fn1 immediate
    t2(ev);                           // fn2 immediate

    jest.advanceTimersByTime(30);
    t1(ev);                           // fn1 queued (fires at 50)
    t2(ev);                           // fn2 queued (fires at 200)

    jest.advanceTimersByTime(20);     // t=50 → fn1 trailing fires
    expect(fn1).toHaveBeenCalledTimes(2);
    expect(fn2).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(150);    // t=200 → fn2 trailing fires
    expect(fn2).toHaveBeenCalledTimes(2);
  });

  it('does not share state between separate throttleEvent() instances', () => {
    const fn = jest.fn();
    const t1 = throttleEvent(fn, 100);
    const t2 = throttleEvent(fn, 100);

    t1(ev);                           // fn: call 1 (via t1)
    t2(ev);                           // fn: call 2 (via t2, independent)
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
  beforeEach(async () => {
    await resetPixel();
    setSiteId('test-site');
  });

  afterEach(() => setSiteId(undefined));

  it('calls transmitData when beforeunload fires', async () => {
    const beaconMock = jest.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', {
      value: beaconMock,
      configurable: true,
      writable: true,
    });

    await setupPixel();

    window.dispatchEvent(new Event('beforeunload'));

    await Promise.resolve();

    expect(get_grid_data).toHaveBeenCalled();
  });
});
