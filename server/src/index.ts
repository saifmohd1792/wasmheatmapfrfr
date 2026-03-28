import 'dotenv/config';
import express from 'express';
import heatmapRouter from './routes/heatmap';

const app  = express();
const PORT = parseInt(process.env.PORT ?? '3000', 10);

/** Maximum body size accepted by the collect endpoint. */
const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

// ── Body parsers ─────────────────────────────────────────────────────────────

// The collect endpoint sends raw binary — parse it before the router.
// express.raw rejects anything > limit with a 413 automatically.
app.use(
  '/api/heatmap/collect',
  express.raw({
    type:  'application/octet-stream',
    limit: MAX_PAYLOAD_BYTES,
  })
);

// Remaining routes use JSON.
app.use(express.json());

// ── Routes ───────────────────────────────────────────────────────────────────

app.use('/api/heatmap', heatmapRouter);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: Date.now() });
});

// ── Start ────────────────────────────────────────────────────────────────────
// Only bind to the port when this file is the main entry point.
// When imported by tests (supertest), the Express app is used directly
// without binding a port, so tests don't conflict with running servers.

export { app };

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`[server] heatmap API listening on port ${PORT}`);
  });
  // 30-second request timeout (spec requirement).
  server.timeout = 30_000;
  // eslint-disable-next-line import/no-default-export
  module.exports.default = server;
}
