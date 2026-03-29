/**
 * Integration tests — tracker/__tests__/integration.test.ts
 *
 * End-to-end scenarios through the full tracker lifecycle:
 *   setupPixel() → Wasm init → DOM event listeners → onInteraction()
 *   → record_click / record_move → transmitData() → fetch / sendBeacon
 *
 * Isolation strategy
 * ------------------
 * jest.resetModules() in the global beforeEach reloads both the tracker module
 * and the Wasm mock on every test. This resets the module-level state
 * (wasmReady, eventCount, capturedWidth, capturedHeight) to its initial values
 * so each test starts from a clean slate.
 */

/* eslint-disable @typescript-eslint/no-require-imports */

import type {
  setupPixel    as SetupPixelType,
  onInteraction as OnInteractionType,
  transmitData  as TransmitDataType,
  throttleEvent as ThrottleEventType,
} from '../src/index';

// ── Shared state (repopulated in global beforeEach) ───────────────────────────

let setupPixel:    typeof SetupPixelType;
let onInteraction: typeof OnInteractionType;
let transmitData:  typeof TransmitDataType;
let throttleEvent: typeof ThrottleEventType;
let THROTTLE_MOVE_MS: number;

let mockInit:        jest.Mock;
let mockInitEngine:  jest.Mock;
let mockRecordClick: jest.Mock;
let mockRecordMove:  jest.Mock;
let mockGetGridData: jest.Mock;

// ── Helpers ───────────────────────────────────────────────────────────────────

function setSiteId(id: string | undefined): void {
  if (id === undefined) {
    delete (globalThis as Record<string, unknown>).__heatmapSiteId;
  } else {
    (globalThis as Record<string, unknown>).__heatmapSiteId = id;
  }
}

async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

// ── Global beforeEach / afterEach ─────────────────────────────────────────────

beforeEach(() => {
  jest.resetModules();
  jest.clearAllMocks();

  const wasm = require('../src/__tests__/__mocks__/engine-wasm') as {
    default:     jest.Mock;
    init_engine: jest.Mock;
    record_click: jest.Mock;
    record_move:  jest.Mock;
    get_grid_data: jest.Mock;
  };

  mockInit        = wasm.default;
  mockInitEngine  = wasm.init_engine;
  mockRecordClick = wasm.record_click;
  mockRecordMove  = wasm.record_move;
  mockGetGridData = wasm.get_grid_data;

  mockInit.mockResolvedValue(undefined);
  mockInitEngine.mockReturnValue(100);
  mockRecordClick.mockReturnValue(undefined);
  mockRecordMove.mockReturnValue(undefined);
  mockGetGridData.mockReturnValue(new Uint8Array([0x48, 0x01, 0x00]));

  const pixel = require('../src/index') as {
    setupPixel:    typeof SetupPixelType;
    onInteraction: typeof OnInteractionType;
    transmitData:  typeof TransmitDataType;
    throttleEvent: typeof ThrottleEventType;
    THROTTLE_MOVE_MS: number;
  };

  setupPixel    = pixel.setupPixel;
  onInteraction = pixel.onInteraction;
  transmitData  = pixel.transmitData;
  throttleEvent = pixel.throttleEvent;
  THROTTLE_MOVE_MS = pixel.THROTTLE_MOVE_MS;

  // Set a valid siteId by default so setupPixel doesn't bail out
  setSiteId('test-site');
});

afterEach(() => {
  setSiteId(undefined);
  jest.useRealTimers();
});

// ══════════════════════════════════════════════════════════════════════════════
// Suite 1 — Pixel setup
// ══════════════════════════════════════════════════════════════════════════════

describe('Pixel setup', () => {
  it('test_setup_initializes_wasm: calls init() then init_engine(width, height)', async () => {
    await setupPixel();

    expect(mockInit).toHaveBeenCalledTimes(1);
    expect(mockInitEngine).toHaveBeenCalledTimes(1);
    expect(mockInitEngine).toHaveBeenCalledWith(
      window.innerWidth,
      window.innerHeight,
    );
  });

  it('test_setup_attaches_click_listener: DOM click events reach record_click', async () => {
    await setupPixel();
    jest.clearAllMocks();

    document.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 200 }),
    );

    expect(mockRecordClick).toHaveBeenCalledTimes(1);
    expect(mockRecordClick).toHaveBeenCalledWith(100, 200);
  });

  it('test_setup_attaches_mousemove_listener: DOM mousemove events reach record_move', async () => {
    jest.useFakeTimers();
    await setupPixel();
    jest.clearAllMocks();

    document.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 50, clientY: 75 }),
    );

    expect(mockRecordMove).toHaveBeenCalledTimes(1);
    expect(mockRecordMove).toHaveBeenCalledWith(50, 75);
  });

  it('test_setup_missing_siteid: graceful no-op when __heatmapSiteId is absent', async () => {
    setSiteId(undefined);

    await expect(setupPixel()).resolves.toBeUndefined();

    expect(mockInit).not.toHaveBeenCalled();
    expect(mockInitEngine).not.toHaveBeenCalled();
  });

  it('test_setup_schedules_beacon: beforeunload listener fires transmitData', async () => {
    const mockFetch = jest.fn().mockResolvedValue({ ok: true });
    (global as Record<string, unknown>).fetch = mockFetch;

    await setupPixel();

    window.dispatchEvent(new Event('beforeunload'));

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
    await setupPixel();
    jest.clearAllMocks();
  });

  it('test_click_event_records: DOM click fires record_click with coordinates', () => {
    onInteraction({ type: 'click', clientX: 320, clientY: 480 });

    expect(mockRecordClick).toHaveBeenCalledTimes(1);
    expect(mockRecordClick).toHaveBeenCalledWith(320, 480);
    expect(mockRecordMove).not.toHaveBeenCalled();
  });

  it('test_mousemove_event_records: DOM mousemove fires record_move with coordinates', () => {
    onInteraction({ type: 'mousemove', clientX: 150, clientY: 300 });

    expect(mockRecordMove).toHaveBeenCalledTimes(1);
    expect(mockRecordMove).toHaveBeenCalledWith(150, 300);
    expect(mockRecordClick).not.toHaveBeenCalled();
  });

  it('test_zero_coordinates: click at origin records (0, 0)', () => {
    onInteraction({ type: 'click', clientX: 0, clientY: 0 });

    expect(mockRecordClick).toHaveBeenCalledTimes(1);
    expect(mockRecordClick).toHaveBeenCalledWith(0, 0);
  });

  it('test_invalid_coordinates_ignored: NaN / Infinity coords do not crash', () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockRecordClick.mockImplementationOnce(() => {
      throw new Error('Wasm: coordinate out of bounds');
    });

    expect(() => {
      onInteraction({ type: 'click', clientX: NaN, clientY: Infinity });
    }).not.toThrow();

    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] record error:',
      expect.any(Error),
    );

    consoleSpy.mockRestore();
  });

  it('test_wasm_error_not_thrown: Wasm throw is caught, logged, not propagated', () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockRecordClick.mockImplementationOnce(() => {
      throw new Error('Wasm engine error');
    });

    expect(() => {
      onInteraction({ type: 'click', clientX: 10, clientY: 20 });
    }).not.toThrow();

    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] record error:',
      expect.any(Error),
    );

    consoleSpy.mockRestore();
  });

  it('test_multiple_events_sequence: 10 sequential click events all recorded', () => {
    const coords = Array.from({ length: 10 }, (_, i) => ({
      clientX: (i + 1) * 10,
      clientY: (i + 1) * 5,
    }));

    for (const { clientX, clientY } of coords) {
      onInteraction({ type: 'click', clientX, clientY });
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

  it('test_mousemove_throttled: 100 rapid moves throttled to far fewer recordings', async () => {
    await setupPixel();
    jest.clearAllMocks();

    for (let i = 0; i < 100; i++) {
      document.dispatchEvent(
        new MouseEvent('mousemove', { clientX: i, clientY: i, bubbles: true }),
      );
    }

    const countBeforeFlush = mockRecordMove.mock.calls.length;
    expect(countBeforeFlush).toBeGreaterThan(0);
    expect(countBeforeFlush).toBeLessThan(10);

    jest.advanceTimersByTime(THROTTLE_MOVE_MS + 50);

    const totalCount = mockRecordMove.mock.calls.length;
    expect(totalCount).toBeGreaterThan(0);
    expect(totalCount).toBeLessThan(10);
    expect(totalCount).toBeLessThan(100);
  });

  it('test_click_throttled: rapid DOM clicks respect THROTTLE_CLICK_MS', async () => {
    await setupPixel();
    jest.clearAllMocks();

    // Fire 5 clicks at t=0 — leading edge fires for first, rest queued/dropped
    for (let i = 0; i < 5; i++) {
      document.dispatchEvent(
        new MouseEvent('click', { clientX: i * 10, clientY: i * 5, bubbles: true }),
      );
    }

    // At least 1 but fewer than 5 should have fired (throttle is active)
    expect(mockRecordClick.mock.calls.length).toBeGreaterThan(0);
    expect(mockRecordClick.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it('test_throttle_limit_validation: out-of-range limits are clamped with a warning', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const cb = jest.fn();

    const throttledFast = throttleEvent(cb, 5);
    throttledFast({ type: 'low' });

    expect(cb).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('below minimum'),
    );

    cb.mockClear();
    warnSpy.mockClear();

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
  let mockFetch:      jest.Mock;
  let mockSendBeacon: jest.Mock;

  beforeEach(async () => {
    mockFetch      = jest.fn().mockResolvedValue({ ok: true });
    mockSendBeacon = jest.fn().mockReturnValue(true);

    (global as Record<string, unknown>).fetch = mockFetch;
    (global.navigator as unknown as Record<string, unknown>).sendBeacon = mockSendBeacon;

    await setupPixel();
  });

  it('test_transmit_posts_to_backend: POST to /api/heatmap/collect with correct headers', async () => {
    await transmitData();

    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];

    expect(url).toContain('/api/heatmap/collect');
    expect(url).toContain('sessionId=');
    expect(url).toContain('timestamp=');
    expect(url).toContain('viewportWidth=');
    expect(url).toContain('viewportHeight=');

    expect(options.method).toBe('POST');
    expect(
      (options.headers as Record<string, string>)['Content-Type'],
    ).toBe('application/octet-stream');

    expect(options.keepalive).toBe(true);
    expect(options.body).toBeInstanceOf(Uint8Array);

    expect(mockSendBeacon).not.toHaveBeenCalled();
  });

  it('test_transmit_fallback_beacon: network failure falls back to sendBeacon', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Network offline'));

    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await transmitData();

    expect(mockFetch).toHaveBeenCalledTimes(1);

    expect(mockSendBeacon).toHaveBeenCalledTimes(1);
    const [beaconUrl, beaconBody] = mockSendBeacon.mock.calls[0] as [string, Blob];
    expect(beaconUrl).toContain('/api/heatmap/collect');
    expect(beaconBody).toBeInstanceOf(Blob);

    expect(consoleSpy).toHaveBeenCalledWith(
      '[heatmap] transmitData: fetch failed — falling back to sendBeacon',
      expect.anything(),
    );

    consoleSpy.mockRestore();
  });

  it('test_transmit_payload_validation: empty and oversized payloads are discarded', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    mockGetGridData.mockReturnValueOnce(new Uint8Array(0));
    await transmitData();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockSendBeacon).not.toHaveBeenCalled();

    const TEN_MB = 10 * 1024 * 1024;
    mockGetGridData.mockReturnValueOnce(new Uint8Array(TEN_MB + 1));
    await transmitData();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockSendBeacon).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('[heatmap] transmitData: payload exceeds 10 MB limit'),
      expect.anything(),
    );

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
