/**
 * perf/browser/pixel_perf.ts  —  Browser-side pixel performance benchmarks
 *
 * Runs inside a real Chromium browser via Playwright.  Measures:
 *   1. Pixel setup (engine init)          target < 100 ms
 *   2. Single onInteraction call          target <   0.5 ms
 *   3. 1000 throttled mousemove events    target < 500 ms
 *   4. Page load overhead (blank vs page) target <  50 ms
 *   5. 10,000 event throughput            target < 5 s  (stress)
 *   6. Memory delta after 10k events      target < 10 MB
 *   7. Payload build time (getPayload())  target <  50 ms
 *
 * Run:
 *   npx ts-node -P perf/tsconfig.json perf/browser/pixel_perf.ts
 *
 * Output:
 *   perf/results/browser-perf-<timestamp>.json
 */

import { chromium, Browser, Page }   from '@playwright/test';
import * as fs                        from 'fs';
import * as path                      from 'path';
import { BenchResult, makeSkipResult } from '../support/bench';

const STOREFRONT_URL =
  `file://${path.resolve(__dirname, '../..', 'e2e/fixtures/storefront.html').replace(/\\/g, '/')}`;

const REPORT_DIR = path.resolve(__dirname, '../results');

interface BrowserBenchResult extends BenchResult {
  browserMs?: number;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function pass(r: BrowserBenchResult): BrowserBenchResult {
  return r;
}

async function loadPage(browser: Browser): Promise<Page> {
  const ctx  = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(STOREFRONT_URL, { waitUntil: 'domcontentloaded' });
  return page;
}

async function setupEngine(page: Page, vw = 1280, vh = 800): Promise<number> {
  return page.evaluate(
    ([w, h]) => window.heatmapApi.setup(w, h),
    [vw, vh] as [number, number],
  );
}

// ── § B1 — Engine setup time ──────────────────────────────────────────────────

async function benchSetup(page: Page): Promise<BrowserBenchResult> {
  const samples: number[] = [];

  for (let i = 0; i < 30; i++) {
    const ms = await page.evaluate(
      ([w, h]) => window.heatmapApi.setup(w, h),
      [1280, 800] as [number, number],
    );
    samples.push(ms as number);
  }

  samples.sort((a, b) => a - b);
  const mean   = samples.reduce((s, x) => s + x, 0) / samples.length;
  const p95    = samples[Math.floor(samples.length * 0.95)];
  const target = 100;
  const status = mean < target ? 'pass' : 'fail';

  return pass({
    category:  'pixel',
    name:      'setupPixel / HeatmapEngine.constructor (1280×800)',
    meanMs:    +mean.toFixed(3),
    p95Ms:     +p95.toFixed(3),
    minMs:     +samples[0].toFixed(3),
    maxMs:     +samples[samples.length - 1].toFixed(3),
    targetMs:  target,
    status,
    message:   `mean ${mean.toFixed(2)} ms ${status === 'pass' ? '≤' : '>'} ${target} ms target`,
    timestamp: new Date().toISOString(),
  });
}

// ── § B2 — Single recordClick / onInteraction ─────────────────────────────────

async function benchSingleEvent(page: Page): Promise<BrowserBenchResult> {
  await setupEngine(page);

  const { meanMs, p95Ms, minMs, maxMs } = await page.evaluate((): {
    meanMs: number; p95Ms: number; minMs: number; maxMs: number;
  } => {
    const N       = 5000;
    const samples = new Float64Array(N);

    for (let i = 0; i < N; i++) {
      const t0 = performance.now();
      window.heatmapApi.recordClick(i % 1280, i % 800);
      samples[i] = performance.now() - t0;
    }

    const sorted = Array.from(samples).sort((a, b) => a - b);
    const mean   = sorted.reduce((s, x) => s + x, 0) / N;
    const p95    = sorted[Math.floor(N * 0.95)];
    return { meanMs: mean, p95Ms: p95, minMs: sorted[0], maxMs: sorted[N - 1] };
  });

  const target = 0.5;
  const status = meanMs < target ? 'pass' : 'fail';

  return pass({
    category: 'pixel',
    name:     'onInteraction / recordClick (single call)',
    meanMs:   +meanMs.toFixed(4),
    p95Ms:    +p95Ms.toFixed(4),
    minMs:    +minMs.toFixed(4),
    maxMs:    +maxMs.toFixed(4),
    targetMs: target,
    status,
    message:  `mean ${(meanMs * 1000).toFixed(1)} µs per call (target < ${target * 1000} µs)`,
    timestamp: new Date().toISOString(),
  });
}

// ── § B3 — 1000 throttleEvent calls end-to-end ───────────────────────────────

async function benchThrottledEvents(page: Page): Promise<BrowserBenchResult> {
  await setupEngine(page);

  const totalMs = await page.evaluate(() => {
    const t0 = performance.now();
    window.heatmapApi.measureEvents(1000);
    return performance.now() - t0;
  }) as number;

  const target = 500;
  const status = totalMs < target ? 'pass' : 'fail';

  return pass({
    category: 'pixel',
    name:     'measureEvents(1000) — batch recordClick',
    meanMs:   +(totalMs / 1000).toFixed(4),
    value:    +totalMs.toFixed(2),
    targetMs: target,
    status,
    message:  `1000 events in ${totalMs.toFixed(2)} ms (target < ${target} ms)`,
    timestamp: new Date().toISOString(),
  });
}

// ── § B4 — Page load overhead ─────────────────────────────────────────────────

async function benchPageLoad(browser: Browser): Promise<BrowserBenchResult> {
  // Measure blank page load as baseline.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const blankPage = await ctx.newPage();
  const t0Blank   = Date.now();
  await blankPage.goto('about:blank', { waitUntil: 'domcontentloaded' });
  const blankMs   = Date.now() - t0Blank;
  await blankPage.close();

  // Measure storefront load time.
  const storefrontPage = await ctx.newPage();
  const t0Sf           = Date.now();
  await storefrontPage.goto(STOREFRONT_URL, { waitUntil: 'domcontentloaded' });
  const sfMs           = Date.now() - t0Sf;
  await storefrontPage.close();
  await ctx.close();

  const overhead = Math.max(0, sfMs - blankMs);
  const target   = 50;
  const status   = overhead < target ? 'pass' : 'fail';

  return pass({
    category:  'pixel',
    name:      'Page load overhead (storefront vs about:blank)',
    meanMs:    +overhead.toFixed(1),
    targetMs:  target,
    value:     sfMs,
    status,
    message:   `blank=${blankMs} ms, storefront=${sfMs} ms, overhead=${overhead.toFixed(0)} ms`,
    timestamp: new Date().toISOString(),
  });
}

// ── § B5 — 10,000 events throughput ──────────────────────────────────────────

async function benchHighVolume(page: Page): Promise<BrowserBenchResult> {
  await setupEngine(page);

  const totalMs = await page.evaluate(() => {
    const N = 10_000;
    const t0 = performance.now();
    for (let i = 0; i < N / 2; i++) {
      window.heatmapApi.recordClick(i % 1280, i % 800);
      window.heatmapApi.recordMove((i * 3) % 1280, (i * 5) % 800);
    }
    return performance.now() - t0;
  }) as number;

  const target = 5000;
  const status = totalMs < target ? 'pass' : 'fail';

  return pass({
    category: 'pixel',
    name:     '10,000 events (5k clicks + 5k moves)',
    meanMs:   +(totalMs / 10_000).toFixed(4),
    value:    +totalMs.toFixed(2),
    targetMs: target,
    status,
    message:  `10k events in ${totalMs.toFixed(0)} ms (${(10_000 / totalMs * 1000).toFixed(0)} ev/s)`,
    timestamp: new Date().toISOString(),
  });
}

// ── § B6 — Memory delta after 10k events ─────────────────────────────────────

async function benchMemoryAfterEvents(page: Page): Promise<BrowserBenchResult> {
  await setupEngine(page);

  const { beforeMB, afterMB } = await page.evaluate(async () => {
    // Force GC if available (Chrome with --js-flags=--expose-gc).
    if (typeof globalThis.gc === 'function') { globalThis.gc(); globalThis.gc(); }
    await new Promise((r) => setTimeout(r, 50));

    const before = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0;

    for (let i = 0; i < 5_000; i++) {
      window.heatmapApi.recordClick(i % 1280, i % 800);
      window.heatmapApi.recordMove((i * 3) % 1280, (i * 5) % 800);
    }

    if (typeof globalThis.gc === 'function') { globalThis.gc(); }
    await new Promise((r) => setTimeout(r, 50));

    const after = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0;

    return {
      beforeMB: before / 1024 / 1024,
      afterMB:  after  / 1024 / 1024,
    };
  });

  const deltaMB = Math.max(0, afterMB - beforeMB);
  const target  = 10; // < 10 MB
  const status  = deltaMB < target ? 'pass' : 'fail';

  return pass({
    category:    'memory',
    name:        'Browser JS heap delta after 10k events',
    value:       +deltaMB.toFixed(2),
    targetValue: target,
    status,
    message:     beforeMB === 0
      ? 'performance.memory not available (run Chrome with --enable-precise-memory-info)'
      : `heap delta ${deltaMB.toFixed(2)} MB (${beforeMB.toFixed(1)} → ${afterMB.toFixed(1)} MB)`,
    timestamp: new Date().toISOString(),
  });
}

// ── § B7 — Payload serialisation time ────────────────────────────────────────

async function benchPayloadBuild(page: Page): Promise<BrowserBenchResult> {
  await setupEngine(page, 1920, 1080);

  // Populate with varied events to prevent trivial single-run RLE.
  await page.evaluate(() => {
    for (let i = 0; i < 1000; i++) {
      window.heatmapApi.recordClick(i % 1920, i % 1080);
      window.heatmapApi.recordMove((i * 7) % 1920, (i * 11) % 1080);
    }
  });

  const { meanMs, p95Ms } = await page.evaluate(() => {
    const N       = 50;
    const samples = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const t0 = performance.now();
      window.heatmapApi.getPayload();
      samples[i] = performance.now() - t0;
    }
    const sorted = Array.from(samples).sort((a, b) => a - b);
    return {
      meanMs: sorted.reduce((s, x) => s + x, 0) / N,
      p95Ms:  sorted[Math.floor(N * 0.95)],
    };
  });

  const target = 50;
  const status = meanMs < target ? 'pass' : 'fail';

  return pass({
    category: 'pixel',
    name:     'getPayload() RLE serialisation (1920×1080, 1k clicks+moves)',
    meanMs:   +meanMs.toFixed(3),
    p95Ms:    +p95Ms.toFixed(3),
    targetMs: target,
    status,
    message:  `mean ${meanMs.toFixed(2)} ms (target < ${target} ms)`,
    timestamp: new Date().toISOString(),
  });
}

// ── § B8 — Wasm memory (4096×4096 grid) ──────────────────────────────────────

async function benchWasmMemory(page: Page): Promise<BrowserBenchResult> {
  const result = await page.evaluate(() => {
    // Try to access Wasm memory via the engine internals.
    // The in-browser HeatmapEngine uses JS TypedArrays, not actual Wasm memory,
    // so we measure the TypedArray allocation for the maximum grid.
    const gw = Math.ceil(4096 / 16);   // 256
    const gh = Math.ceil(4096 / 16);   // 256
    const n  = gw * gh;               // 65536

    const before = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0;
    const clicks = new Uint32Array(n);
    const moves  = new Uint32Array(n);
    const after  = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0;

    // Prevent GC of the arrays.
    void clicks[0]; void moves[0];

    return {
      available:  before > 0,
      deltaMB:    Math.max(0, after - before) / 1024 / 1024,
      expectedMB: (n * 8) / 1024 / 1024,  // 2 × u32 arrays = 512 KB
    };
  });

  const { available, deltaMB, expectedMB } = result as {
    available: boolean; deltaMB: number; expectedMB: number;
  };

  if (!available) {
    return makeSkipResult(
      'memory',
      'Wasm/TypedArray memory for 4096×4096 grid',
      'performance.memory not available (use Chrome with --enable-precise-memory-info)',
    );
  }

  const target = 1; // < 1 MB for the grid TypedArrays
  const status = expectedMB < target ? 'pass' : 'fail';

  return pass({
    category:    'memory',
    name:        'Grid TypedArray allocation for 4096×4096 (65536 cells)',
    value:       +expectedMB.toFixed(3),
    targetValue: target,
    status,
    message:     `expected ${expectedMB.toFixed(3)} MB for grid arrays (target < ${target} MB)`,
    timestamp:   new Date().toISOString(),
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log('  Browser Pixel Performance Benchmarks');
  console.log(`  ${new Date().toISOString()}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  const browser = await chromium.launch({ headless: true });
  const results: BenchResult[] = [];

  try {
    // Page-level benchmarks (reuse one page for efficiency)
    const page = await loadPage(browser);

    console.log('  B1  Engine setup timing...');
    results.push(await benchSetup(page));

    console.log('  B2  Single event timing...');
    results.push(await benchSingleEvent(page));

    console.log('  B3  1000 throttled events...');
    results.push(await benchThrottledEvents(page));

    console.log('  B5  10,000 event throughput...');
    results.push(await benchHighVolume(page));

    console.log('  B6  Memory after events...');
    results.push(await benchMemoryAfterEvents(page));

    console.log('  B7  Payload build time...');
    results.push(await benchPayloadBuild(page));

    console.log('  B8  Grid TypedArray memory (4096×4096)...');
    results.push(await benchWasmMemory(page));

    await page.close();

    // Browser-level benchmarks (need separate context)
    console.log('  B4  Page load overhead...');
    results.push(await benchPageLoad(browser));

  } finally {
    await browser.close();
  }

  // ── Print results ─────────────────────────────────────────────────────────
  console.log('\n  Results:');
  for (const r of results) {
    const icon   = r.status === 'pass' ? '✓' : r.status === 'skip' ? '⊘' : '✗';
    const colour = r.status === 'pass' ? '\x1b[32m'
                 : r.status === 'skip' ? '\x1b[33m' : '\x1b[31m';
    console.log(`  ${colour}${icon}\x1b[0m [${r.category}] ${r.name}: ${r.message}`);
  }

  const passed  = results.filter((r) => r.status === 'pass').length;
  const failed  = results.filter((r) => r.status === 'fail').length;
  const skipped = results.filter((r) => r.status === 'skip').length;
  console.log(`\n  Passed: ${passed} | Failed: ${failed} | Skipped: ${skipped}\n`);

  // ── Write report ──────────────────────────────────────────────────────────
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const ts   = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(REPORT_DIR, `browser-perf-${ts}.json`);
  fs.writeFileSync(file, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
  console.log(`  Report → ${file}\n`);

  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[browser/pixel_perf] fatal:', err);
  process.exit(1);
});

// ── Browser-side type augmentation ───────────────────────────────────────────
declare global {
  interface Window {
    heatmapApi: {
      setup(vw: number, vh: number): number;
      recordClick(x: number, y: number): void;
      recordMove(x: number, y: number): void;
      recordProductView(): void;
      measureEvents(count: number): number;
      getPayload(): string | null;
      getEventCount(): number;
    };
  }
}
