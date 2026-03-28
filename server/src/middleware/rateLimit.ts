/**
 * rateLimit.ts
 *
 * Rate limit: 10 requests per second per store (keyed on storeId query param).
 * Falls back to IP address if storeId is absent (pre-auth requests).
 *
 * The middleware runs BEFORE auth so that abusive unauthenticated traffic
 * is also throttled.
 */

import rateLimit from 'express-rate-limit';
import { Request } from 'express';

export const heatmapCollectRateLimit = rateLimit({
  windowMs:       1_000,  // 1-second window
  max:            10,     // max 10 requests per window per key
  standardHeaders: true,  // emit RateLimit-* headers (RFC 6585)
  legacyHeaders:  false,

  /**
   * Key per store so one store's traffic cannot starve another.
   * Falls back to client IP for unauthenticated or malformed requests.
   */
  keyGenerator: (req: Request): string => {
    const storeId = req.query.storeId;
    return typeof storeId === 'string' && storeId.trim()
      ? `store:${storeId}`
      : `ip:${req.ip ?? 'unknown'}`;
  },

  handler: (_req, res) => {
    res.status(429).json({
      error: 'Rate limit exceeded: maximum 10 requests per second per store',
    });
  },
});
