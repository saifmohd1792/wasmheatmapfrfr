/**
 * auth.ts — Site authorisation middleware
 *
 * Every request must include:
 *   Authorization: Bearer <collect_token>
 *
 * The collect_token is a server-generated secret issued when a site is
 * registered.  It is stored in the sites table.  The siteId is
 * cross-checked against the token so a token cannot be used for a different
 * site.
 *
 * Two variants:
 *   validateSiteAuth      — siteId comes from req.query  (POST /collect)
 *   validateSiteAuthParam — siteId comes from req.params (GET  /:siteId)
 */

import { Request, Response, NextFunction } from 'express';
import { query } from '../db/index';

// Augment Express Request so downstream handlers see req.siteId.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      siteId?: string;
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
 * Verify (siteId, collectToken) against the sites table.
 * On success: sets req.siteId and calls next().
 * On failure: writes 401 or 500 and returns.
 */
async function verifySiteToken(
  siteId:       string,
  collectToken: string,
  req:          Request,
  res:          Response,
  next:         NextFunction
): Promise<void> {
  try {
    const result = await query<{ id: string }>(
      `SELECT id FROM sites
         WHERE id = $1
           AND collect_token = $2
         LIMIT 1`,
      [siteId, collectToken]
    );

    if ((result.rowCount ?? 0) === 0) {
      res.status(401).json({ error: 'Invalid site credentials' });
      return;
    }

    req.siteId = siteId;
    next();
  } catch (err) {
    console.error('[auth] database error:', (err as Error).message);
    res.status(500).json({ error: 'Internal server error during authentication' });
  }
}

// ── Exported middleware ───────────────────────────────────────────────────────

/**
 * For POST /collect — siteId is a query parameter.
 *
 * Returns:
 *   401 – missing/empty siteId query param
 *   401 – missing/malformed Authorization header
 *   401 – siteId not found or token mismatch
 *   500 – unexpected database error
 */
export async function validateSiteAuth(
  req:  Request,
  res:  Response,
  next: NextFunction
): Promise<void> {
  const siteId = (req.query.siteId ?? '') as string;
  if (!siteId.trim()) {
    res.status(401).json({ error: 'Missing required query parameter: siteId' });
    return;
  }

  const token = extractBearerToken(req, res);
  if (!token) return;

  await verifySiteToken(siteId, token, req, res, next);
}

/**
 * For GET /:siteId — siteId is a path parameter.
 *
 * Returns:
 *   401 – missing/malformed Authorization header
 *   401 – siteId not found or token mismatch
 *   500 – unexpected database error
 * (siteId format is validated before this middleware is called)
 */
export async function validateSiteAuthParam(
  req:  Request,
  res:  Response,
  next: NextFunction
): Promise<void> {
  const siteId = req.params.siteId ?? '';

  const token = extractBearerToken(req, res);
  if (!token) return;

  await verifySiteToken(siteId, token, req, res, next);
}
