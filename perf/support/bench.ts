/**
 * perf/support/bench.ts
 *
 * Lightweight benchmark primitives used by perf/load_test.ts and
 * perf/browser/pixel_perf.ts.
 *
 * Design goals:
 *   - Zero external dependencies (only Node.js built-ins)
 *   - Nanosecond precision via process.hrtime.bigint()
 *   - Structured output compatible with perf/reports/generate_report.ts
 */

import * as v8 from 'v8';

// ── Result types ──────────────────────────────────────────────────────────────

export type BenchStatus = 'pass' | 'fail' | 'skip';

export interface BenchResult {
  /** Category: 'wasm' | 'pixel' | 'backend' | 'memory' | 'stress' | 'load' */
  category:    string;
  /** Test name, e.g. "init_engine(1920,1080)" */
  name:        string;
  /** Mean elapsed time in milliseconds (undefined for memory/count metrics). */
  meanMs?:     number;
  /** p95 elapsed time in milliseconds. */
  p95Ms?:      number;
  /** Minimum elapsed time in milliseconds. */
  minMs?:      number;
  /** Maximum elapsed time in milliseconds. */
  maxMs?:      number;
  /** Target SLA in milliseconds. */
  targetMs?:   number;
  /** Measured value (memory bytes, event count, request count). */
  value?:      number;
  /** Target upper bound for value (bytes, count). */
  targetValue?: number;
  /** Requests per second (for throughput metrics). */
  rps?:        number;
  /** Pass / fail / skip vs the declared target. */
  status:      BenchStatus;
  /** Human-readable message. */
  message:     string;
  /** ISO timestamp when this result was captured. */
  timestamp:   string;
}

// ── Timing helpers ────────────────────────────────────────────────────────────

/** Returns the current monotonic time in milliseconds (sub-ms precision). */
export function nowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

/**
 * Run `fn` exactly `iterations` times, record elapsed ms for each call,
 * and return descriptive statistics.
 */
export async function timeFn(
  fn:         () => unknown | Promise<unknown>,
  iterations: number,
): Promise<{ meanMs: number; p95Ms: number; minMs: number; maxMs: number; samples: number[] }> {
  const samples: number[] = [];

  for (let i = 0; i < iterations; i++) {
    const t0 = nowMs();
    await fn();
    samples.push(nowMs() - t0);
  }

  samples.sort((a, b) => a - b);
  const mean   = samples.reduce((s, x) => s + x, 0) / samples.length;
  const p95idx = Math.floor(samples.length * 0.95);

  return {
    meanMs: mean,
    p95Ms:  samples[p95idx] ?? samples[samples.length - 1],
    minMs:  samples[0],
    maxMs:  samples[samples.length - 1],
    samples,
  };
}

/**
 * Run a batch of `concurrency` async operations concurrently and return the
 * wall-clock duration in milliseconds.
 */
export async function concurrentBatch<T>(
  factory: (index: number) => Promise<T>,
  concurrency: number,
): Promise<{ wallMs: number; results: T[] }> {
  const t0 = nowMs();
  const results = await Promise.all(
    Array.from({ length: concurrency }, (_, i) => factory(i))
  );
  return { wallMs: nowMs() - t0, results };
}

// ── Memory helpers ────────────────────────────────────────────────────────────

export interface MemorySnapshot {
  heapUsedMB:  number;
  heapTotalMB: number;
  externalMB:  number;
  rssMB:       number;
}

export function memSnapshot(): MemorySnapshot {
  const m = process.memoryUsage();
  return {
    heapUsedMB:  m.heapUsed  / 1024 / 1024,
    heapTotalMB: m.heapTotal / 1024 / 1024,
    externalMB:  m.external  / 1024 / 1024,
    rssMB:       m.rss       / 1024 / 1024,
  };
}

/** Force two GC cycles so subsequent memory reads reflect live heap only. */
export function forceGc(): void {
  if (global.gc) {
    global.gc();
    global.gc();
  }
}

/** V8 heap statistics (more detailed than process.memoryUsage). */
export function heapStats(): v8.HeapInfo {
  return v8.getHeapStatistics();
}

// ── Result builder ────────────────────────────────────────────────────────────

export function makeTimingResult(
  category:  string,
  name:      string,
  stats:     { meanMs: number; p95Ms: number; minMs: number; maxMs: number },
  targetMs:  number,
): BenchResult {
  const pass = stats.meanMs <= targetMs;
  return {
    category,
    name,
    meanMs:   round(stats.meanMs),
    p95Ms:    round(stats.p95Ms),
    minMs:    round(stats.minMs),
    maxMs:    round(stats.maxMs),
    targetMs,
    status:   pass ? 'pass' : 'fail',
    message:  pass
      ? `mean ${round(stats.meanMs)} ms ≤ target ${targetMs} ms`
      : `FAIL: mean ${round(stats.meanMs)} ms > target ${targetMs} ms`,
    timestamp: new Date().toISOString(),
  };
}

export function makeMemoryResult(
  category:    string,
  name:        string,
  valueMB:     number,
  targetMB:    number,
): BenchResult {
  const valueBytes  = valueMB  * 1024 * 1024;
  const targetBytes = targetMB * 1024 * 1024;
  const pass = valueMB <= targetMB;
  return {
    category,
    name,
    value:       round(valueMB),
    targetValue: targetMB,
    status:      pass ? 'pass' : 'fail',
    message:     pass
      ? `${round(valueMB, 2)} MB ≤ target ${targetMB} MB`
      : `FAIL: ${round(valueMB, 2)} MB > target ${targetMB} MB`,
    timestamp: new Date().toISOString(),
  };
}

export function makeSkipResult(
  category: string,
  name:     string,
  reason:   string,
): BenchResult {
  return {
    category,
    name,
    status:    'skip',
    message:   `SKIP: ${reason}`,
    timestamp: new Date().toISOString(),
  };
}

export function makeLoadResult(
  category:   string,
  name:       string,
  wallMs:     number,
  errorCount: number,
  total:      number,
  baselineMs: number,
): BenchResult {
  const rps  = (total / wallMs) * 1000;
  const pass = errorCount === 0 && wallMs <= baselineMs * 2;
  return {
    category,
    name,
    meanMs:   round(wallMs / total),
    targetMs: baselineMs * 2,
    rps:      round(rps, 1),
    value:    errorCount,
    status:   pass ? 'pass' : 'fail',
    message:  pass
      ? `${total} requests in ${round(wallMs)} ms, ${round(rps, 1)} rps, 0 errors`
      : `FAIL: ${errorCount} errors or wall ${round(wallMs)} ms > ${baselineMs * 2} ms target`,
    timestamp: new Date().toISOString(),
  };
}

// ── Logging helpers ───────────────────────────────────────────────────────────

const PASS_ICON = '✓';
const FAIL_ICON = '✗';
const SKIP_ICON = '⊘';

export function printResult(r: BenchResult): void {
  const icon = r.status === 'pass' ? PASS_ICON
             : r.status === 'skip' ? SKIP_ICON
             : FAIL_ICON;
  const colour = r.status === 'pass' ? '\x1b[32m'
               : r.status === 'skip' ? '\x1b[33m'
               : '\x1b[31m';
  const reset  = '\x1b[0m';
  console.log(`  ${colour}${icon}${reset} [${r.category}] ${r.name}: ${r.message}`);
}

export function printSection(title: string): void {
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`  ${title}`);
  console.log('─'.repeat(60));
}

// ── Utility ───────────────────────────────────────────────────────────────────

function round(n: number, decimals = 1): number {
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

/** Sleep for `ms` milliseconds (used to let GC settle between benchmarks). */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Check if a URL is reachable (GET with 5 s timeout). */
export async function isServerReachable(url: string): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const tid  = setTimeout(() => ctrl.abort(), 5_000);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      return r.ok;
    } finally {
      clearTimeout(tid);
    }
  } catch {
    return false;
  }
}
