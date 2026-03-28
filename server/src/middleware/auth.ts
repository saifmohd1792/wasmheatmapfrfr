/**
 * auth.ts — Store authorisation middleware
 *
 * Every request must include:
 *   Authorization: Bearer <collect_token>
 *
 * The collect_token is a server-generated secret issued when a merchant
 * installs the app.  It is stored in the stores table.  The storeId is
 * cross-checked against the token so a token cannot be used for a different
 * store.
 *
 * Two variants:
 *   validateStoreAuth      — storeId comes from req.query  (POST /collect)
 *   validateStoreAuthParam — storeId comes from req.params (GET  /:storeId)
 */

import { Request, Response, NextFunction } from 'express';
import { query } from '../db/index';

// Augment Express Request so downstream handlers see req.storeId.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      storeId?: string;
    }
  }
}

// ── Shared validation logic ───────────────────────────────────────────────────

/**
 * Extract and validate the Bearer token from the Authorization header.
 * Returns the token string, or writes a 401 response and returns null.
 */
function extractBearerToken(
  req: Request,
  res: Response
): string | null {
  const authHeader = req.headers.authorization ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: 'Missing or invalid Authorization header (expected: Bearer <token>)',
    });
    return null;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Authorization token is empty' });
    return null;
  }
  return token;
}

/**
 * Verify (storeId, collectToken) against the stores table.
 * On success: sets req.storeId and calls next().
 * On failure: writes 401 or 500 and returns.
 */
async function verifyStoreToken(
  storeId:      string,
  collectToken: string,
  req:          Request,
  res:          Response,
  next:         NextFunction
): Promise<void> {
  try {
    const result = await query<{ id: string }>(
      `SELECT id FROM stores
         WHERE id = $1
           AND collect_token = $2
         LIMIT 1`,
      [storeId, collectToken]
    );

    if ((result.rowCount ?? 0) === 0) {
      res.status(401).json({ error: 'Invalid store credentials' });
      return;
    }

    req.storeId = storeId;
    next();
  } catch (err) {
    console.error('[auth] database error:', (err as Error).message);
    res.status(500).json({ error: 'Internal server error during authentication' });
  }
}

// ── Exported middleware ───────────────────────────────────────────────────────

/**
 * For POST /collect — storeId is a query parameter.
 *
 * Returns:
 *   401 – missing/empty storeId query param
 *   401 – missing/malformed Authorization header
 *   401 – storeId not found or token mismatch
 *   500 – unexpected database error
 */
export async function validateStoreAuth(
  req:  Request,
  res:  Response,
  next: NextFunction
): Promise<void> {
  const storeId = (req.query.storeId ?? '') as string;
  if (!storeId.trim()) {
    res.status(401).json({ error: 'Missing required query parameter: storeId' });
    return;
  }

  const token = extractBearerToken(req, res);
  if (!token) return;

  await verifyStoreToken(storeId, token, req, res, next);
}

/**
 * For GET /:storeId — storeId is a path parameter.
 *
 * Returns:
 *   401 – missing/malformed Authorization header
 *   401 – storeId not found or token mismatch
 *   500 – unexpected database error
 * (storeId format is validated before this middleware is called)
 */
export async function validateStoreAuthParam(
  req:  Request,
  res:  Response,
  next: NextFunction
): Promise<void> {
  const storeId = req.params.storeId ?? '';

  const token = extractBearerToken(req, res);
  if (!token) return;

  await verifyStoreToken(storeId, token, req, res, next);
}
