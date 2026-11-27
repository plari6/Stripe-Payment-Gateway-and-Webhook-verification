import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/** Conservative security headers for an API that also serves a few small HTML pages. */
export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; frame-ancestors 'none'; base-uri 'none'");
  if (_req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
}

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Bearer API key check for server-to-server calls from the SaaS backend (constant-time compare). */
export function requireApiKey(apiKey: string | undefined, allowWithoutKey = false) {
  const expected = apiKey ? digest(apiKey) : null;
  return (req: Request, res: Response, next: NextFunction) => {
    if (!expected) {
      if (allowWithoutKey) return next();
      return res.status(503).json({ error: 'api_key_not_configured', message: 'set APP_API_KEY to enable the billing API' });
    }
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : (req.get('x-api-key') ?? '');
    if (!token || !timingSafeEqual(digest(token), expected)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  };
}

/** Fixed-window in-memory rate limiter per client IP. Use Redis or the proxy for multi-instance limits. */
export function rateLimit(opts: { windowMs: number; max: number; name: string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  let lastSweep = Date.now();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    if (now - lastSweep > opts.windowMs) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
      lastSweep = now;
    }
    const key = req.ip ?? 'unknown';
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + opts.windowMs };
      hits.set(key, entry);
    }
    entry.count++;
    res.setHeader('RateLimit-Limit', String(opts.max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, opts.max - entry.count)));
    if (entry.count > opts.max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'rate_limited', limiter: opts.name });
    }
    next();
  };
}
