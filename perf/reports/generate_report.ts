#!/usr/bin/env node
/**
 * perf/reports/generate_report.ts  —  Stakeholder report generator
 *
 * Reads all JSON result files from perf/results/ and generates:
 *   • perf/results/report-<timestamp>.html  (visual HTML report)
 *   • perf/results/report-<timestamp>.md    (Markdown summary)
 *
 * Run:
 *   npx ts-node -P perf/tsconfig.json perf/reports/generate_report.ts
 *
 *   # Point at a specific results directory:
 *   RESULTS_DIR=perf/results npx ts-node ... perf/reports/generate_report.ts
 */

import * as fs   from 'fs';
import * as path from 'path';
import { BenchResult } from '../support/bench';

const RESULTS_DIR = process.env.RESULTS_DIR ?? path.resolve(__dirname, '../results');

// ── Types ─────────────────────────────────────────────────────────────────────

interface ReportFile {
  generatedAt: string;
  serverBase?: string;
  summary?: { total: number; passed: number; failed: number; skipped: number };
  results: BenchResult[];
}

// ── Load all JSON result files ────────────────────────────────────────────────

function loadResults(): ReportFile[] {
  if (!fs.existsSync(RESULTS_DIR)) {
    console.warn(`Results directory not found: ${RESULTS_DIR}`);
    return [];
  }

  return fs
    .readdirSync(RESULTS_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('report-'))
    .sort()
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, f), 'utf8')) as ReportFile;
      } catch {
        return null;
      }
    })
    .filter((x): x is ReportFile => x !== null);
}

// ── Aggregation helpers ───────────────────────────────────────────────────────

function allResults(files: ReportFile[]): BenchResult[] {
  return files.flatMap((f) => f.results);
}

function groupBy<T>(arr: T[], key: (x: T) => string): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const item of arr) {
    const k = key(item);
    (out[k] ??= []).push(item);
  }
  return out;
}

// ── Markdown report ───────────────────────────────────────────────────────────

function generateMarkdown(files: ReportFile[]): string {
  const results  = allResults(files);
  const passed   = results.filter((r) => r.status === 'pass').length;
  const failed   = results.filter((r) => r.status === 'fail').length;
  const skipped  = results.filter((r) => r.status === 'skip').length;
  const total    = results.length;
  const generated = new Date().toISOString();

  const lines: string[] = [];
  lines.push(`# Heatmap Performance Report`);
  lines.push(`\nGenerated: ${generated}\n`);
  lines.push(`## Executive Summary\n`);
  lines.push(`| Metric  | Value |`);
  lines.push(`|---------|-------|`);
  lines.push(`| Total benchmarks | ${total} |`);
  lines.push(`| Passed           | ${passed} ✓ |`);
  lines.push(`| Failed           | ${failed} ${failed > 0 ? '✗ **ACTION REQUIRED**' : ''} |`);
  lines.push(`| Skipped          | ${skipped} ⊘ |`);
  lines.push(`| Pass rate        | ${total > 0 ? ((passed / (total - skipped)) * 100).toFixed(1) : 'N/A'}% |`);
  lines.push('');

  if (failed > 0) {
    lines.push(`## ⚠ Failed Benchmarks\n`);
    for (const r of results.filter((r) => r.status === 'fail')) {
      lines.push(`- **[${r.category}] ${r.name}**: ${r.message}`);
    }
    lines.push('');
  }

  const byCategory = groupBy(results, (r) => r.category);
  const CATEGORY_ORDER = ['wasm', 'pixel', 'backend', 'load', 'memory', 'stress', 'db'];

  for (const cat of CATEGORY_ORDER) {
    const catResults = byCategory[cat];
    if (!catResults?.length) continue;

    const catName = {
      wasm: 'Wasm Engine',
      pixel: 'Pixel JS / Browser',
      backend: 'Backend HTTP',
      load: 'Concurrent Load',
      memory: 'Memory Profiling',
      stress: 'Stress Test',
      db: 'Database Volume',
    }[cat] ?? cat;

    lines.push(`## ${catName}\n`);
    lines.push(`| Benchmark | Mean ms | p95 ms | Target ms | Status |`);
    lines.push(`|-----------|---------|--------|-----------|--------|`);

    for (const r of catResults) {
      const status = r.status === 'pass' ? '✓ PASS'
                   : r.status === 'skip' ? '⊘ SKIP'
                   : '✗ FAIL';
      const mean   = r.meanMs  != null ? r.meanMs.toFixed(2)  : r.value?.toString() ?? '—';
      const p95    = r.p95Ms   != null ? r.p95Ms.toFixed(2)   : '—';
      const target = r.targetMs != null ? r.targetMs.toFixed(0)
                   : r.targetValue != null ? `${r.targetValue} (value)` : '—';
      lines.push(`| ${r.name} | ${mean} | ${p95} | ${target} | ${status} |`);
    }
    lines.push('');
  }

  lines.push(`## Performance Targets Reference\n`);
  lines.push(`| Component | Metric | Target |`);
  lines.push(`|-----------|--------|--------|`);
  lines.push(`| Wasm | init_engine(1920,1080) | < 10 ms |`);
  lines.push(`| Wasm | record_click (single) | < 1 ms |`);
  lines.push(`| Wasm | record_click × 1000 | < 1 s |`);
  lines.push(`| Wasm | get_grid_data | < 50 ms |`);
  lines.push(`| Wasm | generate_docx_report | < 500 ms |`);
  lines.push(`| Pixel | setupPixel | < 100 ms |`);
  lines.push(`| Pixel | onInteraction (single) | < 0.5 ms |`);
  lines.push(`| Pixel | 1000 throttled events | < 500 ms |`);
  lines.push(`| Pixel | page load overhead | < 50 ms |`);
  lines.push(`| Backend | POST /collect (10 MB) | < 1 s |`);
  lines.push(`| Backend | GET /grid (cached) | < 50 ms |`);
  lines.push(`| Backend | GET /stats (cached) | < 50 ms |`);
  lines.push(`| Load | 100 concurrent POST | < 2× baseline |`);
  lines.push(`| Load | 50 concurrent GET | < 2× baseline |`);
  lines.push(`| Memory | Wasm 4096×4096 grid | < 1 MB |`);
  lines.push(`| Memory | JS heap after 10k events | < 10 MB |`);
  lines.push(`| Memory | Backend after 1000 sessions | < 100 MB |`);

  lines.push('');
  lines.push(`## Profiling Tools\n`);
  lines.push('```bash');
  lines.push('# Node.js profiling with clinic.js');
  lines.push('npm install -g clinic');
  lines.push('clinic doctor -- node server/dist/index.js');
  lines.push('clinic flame  -- node server/dist/index.js  # flamegraph');
  lines.push('clinic bubbleprof -- node server/dist/index.js  # async analysis');
  lines.push('');
  lines.push('# Chrome DevTools memory profiling');
  lines.push('# Open Chrome → DevTools → Memory → Heap Snapshot');
  lines.push('# Load e2e/fixtures/storefront.html, run heatmapApi.setup(1280,800)');
  lines.push('# Record 10k events, take another snapshot, compare allocations');
  lines.push('');
  lines.push('# Lighthouse page performance');
  lines.push('npx lighthouse http://localhost:3000/test-storefront --output=json \\');
  lines.push('  --output-path=perf/results/lighthouse.json');
  lines.push('');
  lines.push('# k6 full scenario with JSON output');
  lines.push('k6 run --env STORES_FILE=perf/k6/test_stores.json \\');
  lines.push('       --out json=perf/results/k6-full.json \\');
  lines.push('       perf/k6/full_scenario.js');
  lines.push('```');

  return lines.join('\n');
}

// ── HTML report ───────────────────────────────────────────────────────────────

function statusColour(status: BenchResult['status']): string {
  return status === 'pass' ? '#22c55e'
       : status === 'skip' ? '#f59e0b'
       : '#ef4444';
}

function statusLabel(status: BenchResult['status']): string {
  return status === 'pass' ? '✓ PASS'
       : status === 'skip' ? '⊘ SKIP'
       : '✗ FAIL';
}

function generateHtml(files: ReportFile[]): string {
  const results  = allResults(files);
  const passed   = results.filter((r) => r.status === 'pass').length;
  const failed   = results.filter((r) => r.status === 'fail').length;
  const skipped  = results.filter((r) => r.status === 'skip').length;
  const total    = results.length;
  const passRate = total > 0 ? ((passed / Math.max(1, total - skipped)) * 100).toFixed(1) : '0';
  const generated = new Date().toISOString();

  const byCategory = groupBy(results, (r) => r.category);
  const CATEGORY_ORDER = ['wasm', 'pixel', 'backend', 'load', 'memory', 'stress', 'db'];

  function tableRows(catResults: BenchResult[]): string {
    return catResults.map((r) => {
      const mean   = r.meanMs  != null ? `${r.meanMs.toFixed(2)} ms`  : r.value != null ? `${r.value}` : '—';
      const p95    = r.p95Ms   != null ? `${r.p95Ms.toFixed(2)} ms`   : '—';
      const target = r.targetMs != null ? `${r.targetMs} ms`
                   : r.targetValue != null ? String(r.targetValue) : '—';
      return `
        <tr>
          <td>${escHtml(r.name)}</td>
          <td class="num">${mean}</td>
          <td class="num">${p95}</td>
          <td class="num">${target}</td>
          <td>
            <span class="badge" style="background:${statusColour(r.status)}">
              ${statusLabel(r.status)}
            </span>
          </td>
          <td class="msg">${escHtml(r.message)}</td>
        </tr>`;
    }).join('');
  }

  function sections(): string {
    return CATEGORY_ORDER
      .filter((cat) => byCategory[cat]?.length)
      .map((cat) => {
        const label = {
          wasm:    'Wasm Engine',
          pixel:   'Pixel JS / Browser',
          backend: 'Backend HTTP',
          load:    'Concurrent Load',
          memory:  'Memory Profiling',
          stress:  'Stress Test',
          db:      'Database Volume',
        }[cat] ?? cat;

        return `
      <section>
        <h2>${label}</h2>
        <table>
          <thead>
            <tr>
              <th>Benchmark</th><th>Mean</th><th>p95</th><th>Target</th>
              <th>Status</th><th>Details</th>
            </tr>
          </thead>
          <tbody>
            ${tableRows(byCategory[cat])}
          </tbody>
        </table>
      </section>`;
      })
      .join('');
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Heatmap Performance Report</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body   { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; padding: 2rem; }
    h1     { font-size: 1.8rem; font-weight: 700; color: #f1f5f9; margin-bottom: 0.5rem; }
    h2     { font-size: 1.2rem; font-weight: 600; color: #94a3b8; margin: 2rem 0 0.75rem; }
    .meta  { color: #64748b; font-size: 0.85rem; margin-bottom: 2rem; }
    .summary-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 1rem;
      margin-bottom: 2rem;
    }
    .card  {
      background: #1e293b;
      border-radius: 8px;
      padding: 1.25rem;
      text-align: center;
    }
    .card .num { font-size: 2.5rem; font-weight: 700; }
    .card .lbl { font-size: 0.8rem; color: #94a3b8; margin-top: 0.25rem; }
    .green { color: #22c55e; }
    .red   { color: #ef4444; }
    .amber { color: #f59e0b; }
    section { margin-bottom: 2rem; }
    table  {
      width: 100%;
      border-collapse: collapse;
      background: #1e293b;
      border-radius: 8px;
      overflow: hidden;
      font-size: 0.85rem;
    }
    thead  { background: #0f172a; color: #94a3b8; }
    th, td { padding: 0.6rem 0.75rem; text-align: left; border-bottom: 1px solid #334155; }
    tr:last-child td { border-bottom: none; }
    .num   { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
    .msg   { color: #94a3b8; font-size: 0.8rem; }
    .badge {
      display: inline-block;
      padding: 0.15rem 0.5rem;
      border-radius: 9999px;
      font-size: 0.75rem;
      font-weight: 600;
      color: #0f172a;
    }
    tr:hover td { background: #263447; }
  </style>
</head>
<body>
  <h1>Heatmap Performance Report</h1>
  <div class="meta">Generated: ${generated}</div>

  <div class="summary-grid">
    <div class="card">
      <div class="num">${total}</div>
      <div class="lbl">Total</div>
    </div>
    <div class="card">
      <div class="num green">${passed}</div>
      <div class="lbl">Passed</div>
    </div>
    <div class="card">
      <div class="num ${failed > 0 ? 'red' : 'green'}">${failed}</div>
      <div class="lbl">Failed</div>
    </div>
    <div class="card">
      <div class="num amber">${skipped}</div>
      <div class="lbl">Skipped</div>
    </div>
    <div class="card">
      <div class="num ${parseFloat(passRate) >= 90 ? 'green' : 'red'}">${passRate}%</div>
      <div class="lbl">Pass Rate</div>
    </div>
  </div>

  ${sections()}

  <section>
    <h2>Source Files (${files.length} run(s))</h2>
    <table>
      <thead><tr><th>Run</th><th>Generated</th><th>Server</th><th>Passed</th><th>Failed</th></tr></thead>
      <tbody>
        ${files.map((f, i) => `
          <tr>
            <td>#${i + 1}</td>
            <td>${escHtml(f.generatedAt)}</td>
            <td>${escHtml(f.serverBase ?? '—')}</td>
            <td class="green">${f.summary?.passed ?? '—'}</td>
            <td class="${(f.summary?.failed ?? 0) > 0 ? 'red' : 'green'}">${f.summary?.failed ?? '—'}</td>
          </tr>`).join('')}
      </tbody>
    </table>
  </section>
</body>
</html>`;
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const files = loadResults();

  if (files.length === 0) {
    console.warn(
      `No result JSON files found in ${RESULTS_DIR}.\n` +
      'Run perf/load_test.ts and/or perf/browser/pixel_perf.ts first.'
    );
    return;
  }

  const total   = allResults(files).length;
  const passed  = allResults(files).filter((r) => r.status === 'pass').length;
  const failed  = allResults(files).filter((r) => r.status === 'fail').length;
  console.log(`\nLoaded ${files.length} result file(s): ${total} benchmarks (${passed} pass, ${failed} fail)`);

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');

  // HTML report
  const htmlPath = path.join(RESULTS_DIR, `report-${ts}.html`);
  fs.writeFileSync(htmlPath, generateHtml(files), 'utf8');
  console.log(`HTML report → ${htmlPath}`);

  // Markdown report
  const mdPath = path.join(RESULTS_DIR, `report-${ts}.md`);
  fs.writeFileSync(mdPath, generateMarkdown(files), 'utf8');
  console.log(`Markdown    → ${mdPath}\n`);
}

main().catch((err) => {
  console.error('[generate_report] fatal:', err);
  process.exit(1);
});
