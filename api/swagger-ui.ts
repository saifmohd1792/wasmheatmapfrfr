/**
 * swagger-ui.ts
 *
 * Mounts Swagger UI at GET /api/docs and serves the raw OpenAPI spec at
 * GET /api/docs/openapi.yaml.
 *
 * Usage — add to server/src/index.ts BEFORE the heatmap router:
 *
 *   import { mountSwaggerUI } from '../../api/swagger-ui';
 *   mountSwaggerUI(app);
 *
 * Dependencies (add to server/package.json):
 *   "swagger-ui-express": "^5.0.0"
 *   "@types/swagger-ui-express": "^4.1.6"
 *
 * Install:
 *   cd server && npm install swagger-ui-express
 *   cd server && npm install --save-dev @types/swagger-ui-express
 */

import path   from 'path';
import fs     from 'fs';
import yaml   from 'js-yaml';
import express, { Application } from 'express';
import swaggerUi from 'swagger-ui-express';

/**
 * Load and parse the OpenAPI YAML spec.
 *
 * Resolved relative to this file so the path works regardless of where
 * the compiled JS lands.
 */
function loadSpec(): Record<string, unknown> {
  const specPath = path.resolve(__dirname, 'openapi.yaml');
  const raw      = fs.readFileSync(specPath, 'utf8');
  return yaml.load(raw) as Record<string, unknown>;
}

/**
 * Mount Swagger UI on the given Express application.
 *
 * Routes added:
 *   GET /api/docs            — Swagger UI HTML
 *   GET /api/docs/openapi.yaml — raw OpenAPI 3.0 spec (YAML)
 */
export function mountSwaggerUI(app: Application): void {
  const spec = loadSpec();

  // Serve the interactive UI.
  app.use(
    '/api/docs',
    swaggerUi.serve,
    swaggerUi.setup(spec, {
      customSiteTitle: 'Wasm Heatmap API Docs',
      swaggerOptions: {
        // Persist auth token across page reloads.
        persistAuthorization: true,
        // Expand only the tags panel by default; collapse individual operations.
        docExpansion: 'list',
        // Show request duration in the "Try it out" panel.
        displayRequestDuration: true,
        // Enable deep-linking so individual operations have shareable URLs.
        deepLinking: true,
        // Show the schemas section.
        defaultModelsExpandDepth: 1,
      },
    })
  );

  // Serve the raw YAML spec so tooling (e.g. openapi-spec-validator,
  // Postman import) can consume it directly.
  app.get('/api/docs/openapi.yaml', (_req, res) => {
    res.setHeader('Content-Type', 'application/yaml');
    res.sendFile(path.resolve(__dirname, 'openapi.yaml'));
  });

  console.log('[swagger] UI available at /api/docs');
  console.log('[swagger] Raw spec at    /api/docs/openapi.yaml');
}
