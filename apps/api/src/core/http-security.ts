// HTTP security for the API (M10 item 1; decisions.md M10).
// The API answers JSON and file downloads only; the web app (HTML / JS) is served by nginx with its own CSP
// (infra/nginx/web.conf). So the API's CSP forbids everything: a response opened directly runs nothing.
import cors from 'cors';
import helmet from 'helmet';
import type { RequestHandler } from 'express';
import { ATTACHMENT_FILE_NAME_HEADER } from '@albert/shared';
import { env } from '../config/env';
import { AppError } from './errors';

export const apiHelmet = (): RequestHandler =>
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    referrerPolicy: { policy: 'no-referrer' },
    // HSTS only where the API is reached over HTTPS (production behind the TLS proxy).
    strictTransportSecurity: env.NODE_ENV === 'production' ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    frameguard: { action: 'deny' },
  });

/**
 * CORS: only the exact origins in CORS_ORIGIN, with credentials (the refresh cookie). A request from any other
 * origin that carries an Origin header is refused outright (403), so no handler runs for it. Requests without
 * an Origin header (same-origin GETs, server-to-server, probes) are not CORS requests and pass.
 */
export function apiCors(origins: readonly string[] = env.CORS_ORIGINS): RequestHandler {
  const allowed = new Set(origins);
  const corsHandler = cors({
    origin: (origin, cb) => cb(null, origin !== undefined && allowed.has(origin)),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Request-Id', ATTACHMENT_FILE_NAME_HEADER],
    exposedHeaders: ['Content-Disposition', 'X-Request-Id', 'Retry-After', 'X-Content-SHA256', 'Idempotent-Replayed'],
    maxAge: 600,
  });
  return (req, res, next) => {
    const origin = req.get('origin');
    if (origin !== undefined && !allowed.has(origin) && !isSameOrigin(origin, req.get('host'))) {
      next(new AppError('FORBIDDEN', 'Cross-origin request refused'));
      return;
    }
    corsHandler(req, res, next);
  };
}

function isSameOrigin(origin: string, host: string | undefined): boolean {
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
