/**
 * dashboard.js — Heatmap Dashboard
 *
 * Standalone ES module. No bundler required — loaded via <script type="module">.
 *
 * Responsibilities:
 *   - Load heatmap grid + stats from the local server
 *   - Render heatmap overlay on a canvas element
 *   - Display stats (clicks, moves, sessions, heat)
 *   - Generate and display the embed snippet for the tracker
 *   - Export PNG and DOCX reports
 *   - Persist site ID / token / server URL in localStorage
 */

// ── Constants ─────────────────────────────────────────────────────────────────

const CELL_SIZE    = 16;
const OVERLAY_ALPHA = 102;   // 40% opacity

// ── Color gradient ────────────────────────────────────────────────────────────

/**
 * Map a heat byte [0–255] to an RGB triple.
 *   [0,127]   → Blue  (0,0,255) → Green (0,255,0)
 *   [127,255] → Green (0,255,0) → Red   (255,0,0)
 */
export function heatToColor(value) {
  const v = Math.max(0, Math.min(255, Math.round(value)));
  if (v <= 127) {
    const t = v / 127;
    return [0, Math.round(255 * t), Math.round(255 * (1 - t))];
  }
  const t = (v - 127) / 128;
  return [Math.round(255 * t), Math.round(255 * (1 - t)), 0];
}

// ── Previous-frame snapshot ───────────────────────────────────────────────────

const _prevSnapshot = new WeakMap();

/**
 * Render heatmap grid data onto a canvas as a semi-transparent overlay.
 * @param {HTMLCanvasElement} canvas
 * @param {Uint32Array}       gridData  Heat values, row-major
 * @param {number}            [alpha]   Overlay alpha (default 102 ≈ 40%)
 */
export function renderHeatmapOverlay(canvas, gridData, alpha = OVERLAY_ALPHA) {
  if (!canvas.isConnected) throw new Error('canvas: element is not attached to the DOM');

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error("canvas: getContext('2d') returned null");

  const { width, height } = canvas;
  const gridCols    = Math.floor(width  / CELL_SIZE);
  const gridRows    = Math.floor(height / CELL_SIZE);
  const expectedLen = gridRows * gridCols;

  let data = gridData;
  if (gridData.length !== expectedLen) {
    console.warn(`[heatmap] renderHeatmapOverlay: size mismatch — received ${gridData.length}, expected ${expectedLen}`);
    data = new Uint32Array(expectedLen);
    data.set(gridData.subarray(0, Math.min(gridData.length, expectedLen)));
  }

  const prev      = _prevSnapshot.get(canvas);
  const imageData = ctx.createImageData(width, height);
  const px        = imageData.data;

  for (let row = 0; row < gridRows; row++) {
    for (let col = 0; col < gridCols; col++) {
      const cellIdx = row * gridCols + col;
      const rawHeat = data[cellIdx];
      if (prev !== undefined && prev[cellIdx] === rawHeat) continue;

      const heatByte = rawHeat > 255 ? 255 : rawHeat;
      const [r, g, b] = heatToColor(heatByte);
      const x0 = col * CELL_SIZE;
      const y0 = row * CELL_SIZE;

      for (let dy = 0; dy < CELL_SIZE; dy++) {
        const y = y0 + dy;
        if (y >= height) break;
        for (let dx = 0; dx < CELL_SIZE; dx++) {
          const x = x0 + dx;
          if (x >= width) break;
          const i = (y * width + x) * 4;
          px[i]     = r;
          px[i + 1] = g;
          px[i + 2] = b;
          px[i + 3] = alpha;
        }
      }
    }
  }

  ctx.putImageData(imageData, 0, 0);
  _prevSnapshot.set(canvas, data.slice());
}

// ── Embed snippet generator ───────────────────────────────────────────────────

/**
 * Build the three-line HTML embed snippet.
 * @param {string} siteId
 * @param {string} token
 * @param {string} serverUrl
 * @returns {string}
 */
export function buildEmbedSnippet(siteId, token, serverUrl) {
  const site   = siteId   || 'YOUR_SITE_ID';
  const tok    = token    || 'YOUR_COLLECT_TOKEN';
  const server = serverUrl || 'http://localhost:3000';
  return `<!-- Heatmap Tracker -->
<script>
  window.__heatmapSiteId   = '${site}';
  window.__heatmapToken    = '${tok}';
  window.__heatmapEndpoint = '${server}';
<\/script>
<script src="${server}/tracker.js" async><\/script>`;
}

// ── Stats fetching ────────────────────────────────────────────────────────────

/**
 * Fetch heatmap stats from the server.
 * @param {string} siteId
 * @param {string} serverUrl
 * @param {string} token
 * @returns {Promise<object>}
 */
export async function fetchStats(siteId, serverUrl, token) {
  const url = `${serverUrl}/api/heatmap/${encodeURIComponent(siteId)}/stats`;
  const res = await fetch(url, {
    headers: token ? { Authorization: token } : {},
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  return res.json();
}

/**
 * Fetch heatmap grid data from the server.
 * @param {string} siteId
 * @param {string} serverUrl
 * @param {string} token
 * @returns {Promise<{gridData: Uint32Array, gridWidth: number, gridHeight: number, stats: object}>}
 */
export async function fetchGrid(siteId, serverUrl, token) {
  const url = `${serverUrl}/api/heatmap/${encodeURIComponent(siteId)}`;
  const res = await fetch(url, {
    headers: token ? { Authorization: token } : {},
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const json = await res.json();

  // gridData comes back as a base64-encoded LE Uint32Array
  const raw = atob(json.gridData);
  const buf = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
  const gridData = new Uint32Array(buf.buffer);

  return {
    gridData,
    gridWidth:  json.gridWidth,
    gridHeight: json.gridHeight,
    stats:      json.stats,
  };
}

// ── Docx export ───────────────────────────────────────────────────────────────

/**
 * Capture canvas as a PNG Uint8Array.
 * @param {HTMLCanvasElement} canvas
 * @returns {Promise<Uint8Array>}
 */
export function canvasToPng(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) { reject(new Error('toBlob returned null')); return; }
      blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf))).catch(reject);
    }, 'image/png', 1.0);
  });
}

/**
 * Trigger a browser file download.
 * @param {Uint8Array} bytes
 * @param {string}     filename
 * @param {string}     mimeType
 */
function triggerDownload(bytes, filename, mimeType) {
  const blob = new Blob([bytes], { type: mimeType });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 100);
}

// ── DOM helpers ───────────────────────────────────────────────────────────────

function el(id) { return document.getElementById(id); }

function showEl(id, visible = true) {
  const e = el(id);
  if (e) e.hidden = !visible;
}

function setVal(id, value) {
  const e = el(id);
  if (e) e.textContent = value;
}

function fmtNum(n) {
  if (n === undefined || n === null || n === '—') return '—';
  return Number(n).toLocaleString();
}

// ── Application state ─────────────────────────────────────────────────────────

let state = {
  siteId:      '',
  token:       '',
  serverUrl:   'http://localhost:3000',
  interval:    60,
  gridData:    null,
  gridWidth:   0,
  gridHeight:  0,
  stats:       null,
  autoRefresh: null,
};

// ── Persistence ───────────────────────────────────────────────────────────────

function saveSettings() {
  localStorage.setItem('hm_siteId',    state.siteId);
  localStorage.setItem('hm_serverUrl', state.serverUrl);
  localStorage.setItem('hm_interval',  String(state.interval));
  // Token stored in sessionStorage for security
  sessionStorage.setItem('hm_token', state.token);
}

function loadSettings() {
  state.siteId    = localStorage.getItem('hm_siteId')    || '';
  state.serverUrl = localStorage.getItem('hm_serverUrl') || 'http://localhost:3000';
  state.interval  = parseInt(localStorage.getItem('hm_interval') || '60', 10);
  state.token     = sessionStorage.getItem('hm_token')   || '';
}

// ── Render stats panel ────────────────────────────────────────────────────────

function renderStats(stats) {
  if (!stats) return;
  setVal('stat-clicks',   fmtNum(stats.totalClicks   ?? stats.total_clicks));
  setVal('stat-moves',    fmtNum(stats.totalMoves    ?? stats.total_moves));
  setVal('stat-sessions', fmtNum(stats.sessionCount  ?? stats.session_count));
  setVal('stat-avg-heat', fmtNum(stats.averageHeat   ?? stats.average_heat));
  setVal('stat-max-heat', fmtNum(stats.maxHeatValue  ?? stats.max_heat_value));

  const scroll = stats.scrollDepthAvg ?? stats.scroll_depth_avg;
  setVal('stat-scroll', scroll !== undefined ? `${(scroll * 100).toFixed(0)}%` : '—');

  const ts = stats.timestampGenerated ?? stats.timestamp_generated;
  if (ts) el('last-updated').textContent = `Updated: ${new Date(ts).toLocaleTimeString()}`;

  // Top regions table
  const regions = stats.topRegions ?? stats.top_regions;
  const tbody = el('top-regions-body');
  if (regions && regions.length > 0 && tbody) {
    tbody.innerHTML = '';
    regions.forEach((r) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${r.gridRow ?? r.grid_row ?? '—'}</td>
        <td>${r.gridCol ?? r.grid_col ?? '—'}</td>
        <td>${fmtNum(r.heatValue ?? r.heat_value)}</td>
        <td>${fmtNum(r.clickCount ?? r.click_count)}</td>
        <td>${r.estimatedElement ?? r.estimated_element ?? ''}</td>`;
      tbody.appendChild(tr);
    });
    showEl('top-regions-wrap', true);
  }
}

// ── Render heatmap canvas ─────────────────────────────────────────────────────

function renderCanvas() {
  const canvas = el('heatmap-canvas');
  if (!canvas || !state.gridData) return;

  canvas.width  = state.gridWidth  * CELL_SIZE;
  canvas.height = state.gridHeight * CELL_SIZE;

  const alpha = parseInt(el('opacity-slider')?.value || String(OVERLAY_ALPHA), 10);
  renderHeatmapOverlay(canvas, state.gridData, alpha);
  showEl('canvas-empty', false);
}

// ── Load data ─────────────────────────────────────────────────────────────────

async function loadData() {
  if (!state.siteId) {
    showEl('setup-banner', true);
    return;
  }
  showEl('setup-banner', false);

  // Heatmap
  showEl('heatmap-loading', true);
  showEl('heatmap-error', false);
  try {
    const { gridData, gridWidth, gridHeight, stats } =
      await fetchGrid(state.siteId, state.serverUrl, state.token);
    state.gridData   = gridData;
    state.gridWidth  = gridWidth;
    state.gridHeight = gridHeight;
    renderCanvas();
    if (stats) renderStats(stats);
  } catch (err) {
    const errEl = el('heatmap-error');
    if (errEl) { errEl.textContent = `Heatmap error: ${err.message}`; errEl.hidden = false; }
  } finally {
    showEl('heatmap-loading', false);
  }

  // Stats
  showEl('stats-loading', true);
  showEl('stats-error', false);
  try {
    const stats = await fetchStats(state.siteId, state.serverUrl, state.token);
    state.stats = stats;
    renderStats(stats);
  } catch (err) {
    const errEl = el('stats-error');
    if (errEl) { errEl.textContent = `Stats error: ${err.message}`; errEl.hidden = false; }
  } finally {
    showEl('stats-loading', false);
  }
}

// ── Auto-refresh ──────────────────────────────────────────────────────────────

function startAutoRefresh() {
  if (state.autoRefresh) clearInterval(state.autoRefresh);
  if (state.interval > 0) {
    state.autoRefresh = setInterval(() => loadData(), state.interval * 1000);
  }
}

// ── Snippet ───────────────────────────────────────────────────────────────────

function updateSnippet() {
  const siteId    = el('snippet-site-id')?.value  || state.siteId;
  const token     = el('snippet-token')?.value    || state.token;
  const serverUrl = el('snippet-server')?.value   || state.serverUrl;
  const out = el('snippet-output');
  if (out) out.value = buildEmbedSnippet(siteId, token, serverUrl);
}

// ── Fill settings form ────────────────────────────────────────────────────────

function fillForms() {
  const fields = {
    'settings-site-id': state.siteId,
    'settings-token':   state.token,
    'settings-server':  state.serverUrl,
    'settings-interval':String(state.interval),
    'snippet-site-id':  state.siteId,
    'snippet-server':   state.serverUrl,
  };
  Object.entries(fields).forEach(([id, val]) => {
    const e = el(id);
    if (e) e.value = val;
  });
  updateSnippet();
}

// ── Event wiring ──────────────────────────────────────────────────────────────

function bindEvents() {
  // Refresh button
  el('btn-refresh')?.addEventListener('click', () => loadData());

  // Opacity slider → re-render overlay
  el('opacity-slider')?.addEventListener('input', () => {
    if (state.gridData) renderCanvas();
  });

  // Download PNG
  el('btn-download-png')?.addEventListener('click', async () => {
    const canvas = el('heatmap-canvas');
    if (!canvas || !state.gridData) return;
    try {
      const png = await canvasToPng(canvas);
      triggerDownload(png, `heatmap-${state.siteId || 'export'}.png`, 'image/png');
    } catch (err) {
      alert(`PNG export failed: ${err.message}`);
    }
  });

  // Download DOCX (via Wasm if available)
  el('btn-download-docx')?.addEventListener('click', async () => {
    const canvas = el('heatmap-canvas');
    if (!canvas || !state.gridData) {
      alert('Load a heatmap first.');
      return;
    }
    if (!window.wasmModule?.generateDocxReport) {
      alert('DOCX generation requires the Wasm module. Build packages/engine-wasm first.');
      return;
    }
    try {
      const png      = await canvasToPng(canvas);
      const statsJson = JSON.stringify(state.stats || {});
      const docxBytes = window.wasmModule.generateDocxReport(png, statsJson);
      const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      triggerDownload(docxBytes, `heatmap-report-${state.siteId || 'export'}.docx`, mime);
    } catch (err) {
      alert(`DOCX export failed: ${err.message}`);
    }
  });

  // Copy snippet
  el('btn-copy-snippet')?.addEventListener('click', async () => {
    const text = el('snippet-output')?.value || '';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for non-HTTPS
      const ta = el('snippet-output');
      ta?.select();
      document.execCommand('copy');
    }
    const toast = el('copy-toast');
    if (toast) {
      toast.hidden = false;
      setTimeout(() => { toast.hidden = true; }, 2200);
    }
  });

  // Snippet field changes → rebuild snippet
  ['snippet-site-id', 'snippet-token', 'snippet-server'].forEach((id) => {
    el(id)?.addEventListener('input', updateSnippet);
  });

  // Save settings
  el('btn-save-settings')?.addEventListener('click', () => {
    state.siteId    = el('settings-site-id')?.value.trim() || '';
    state.token     = el('settings-token')?.value.trim()   || '';
    state.serverUrl = el('settings-server')?.value.trim()  || 'http://localhost:3000';
    state.interval  = parseInt(el('settings-interval')?.value || '60', 10);
    saveSettings();
    fillForms();
    startAutoRefresh();
    loadData();
  });

  // Clear saved data
  el('btn-clear-settings')?.addEventListener('click', () => {
    if (!confirm('Clear all saved settings?')) return;
    localStorage.removeItem('hm_siteId');
    localStorage.removeItem('hm_serverUrl');
    localStorage.removeItem('hm_interval');
    sessionStorage.removeItem('hm_token');
    state.siteId = state.token = '';
    state.serverUrl = 'http://localhost:3000';
    state.interval  = 60;
    fillForms();
  });
}

// ── Init ──────────────────────────────────────────────────────────────────────

function init() {
  loadSettings();
  fillForms();
  bindEvents();
  startAutoRefresh();

  // Pre-fill snippet from URL params e.g. ?site=my-id&server=http://...
  const params = new URLSearchParams(window.location.search);
  if (params.has('site') && !state.siteId) {
    state.siteId = params.get('site');
    el('settings-site-id') && (el('settings-site-id').value = state.siteId);
    fillForms();
  }

  if (state.siteId) {
    loadData();
  } else {
    showEl('setup-banner', true);
  }
}

init();
