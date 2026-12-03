import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import { env } from '../config/env';

/** Keys whose values never reach a log line, wherever they appear (CLAUDE.md: a hash must never reach logs). */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'password',
  'token',
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.passwordHash',
  '*.password_hash',
  '*.refreshToken',
  '*.accessToken',
  '*.token',
  '*.secret',
];

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  base: { service: 'albert-api' },
  timestamp: pino.stdTimeFunctions.isoTime,
});

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Request id: the proxy's X-Request-Id when it looks like one (nginx $request_id), else a new UUID. */
export function requestIdFor(req: IncomingMessage, res: ServerResponse): string {
  const incoming = req.headers['x-request-id'];
  const id = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-Id', id);
  return id;
}

interface LoggedRequest {
  id?: unknown;
  method?: string;
  url?: string;
  remoteAddress?: string;
  raw?: { ip?: string; auth?: { userId?: string } };
}

/**
 * One structured line per request: id, method, path (no query string: it can carry search terms), status,
 * time, client IP and user id. No headers and no bodies, so no tokens, cookies, passwords or personal data.
 */
export const httpLogger = pinoHttp({
  logger,
  genReqId: requestIdFor,
  customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
  serializers: {
    req: (req: LoggedRequest) => ({
      id: req.id,
      method: req.method,
      path: (req.url ?? '').split('?')[0],
      ip: req.raw?.ip ?? req.remoteAddress,
      userId: req.raw?.auth?.userId,
    }),
    res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
  },
});
