// Rate limits (M10 item 2; decisions.md): login and e-signature per IP and per username, and a general API limit
// per IP. Fixed windows held in memory: one API process (docker-compose.prod.yml runs one replica). A second API
// replica would need a shared store; operations.md says so.
//
// A refusal is AppError RATE_LIMITED (429, Retry-After) and a warn log line with scope, key kind, IP and username:
// never a password or a token.
import type { RequestHandler } from 'express';
import { env } from '../config/env';
import { AppError } from './errors';
import { logger } from './logger';

export type RateScope = 'login' | 'esign' | 'api';

interface Window {
  count: number;
  resetAt: number;
}

export class FixedWindowLimiter {
  private readonly hits = new Map<string, Window>();
  private lastSweep = 0;

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Count one hit for `key`. Returns 0 when allowed, else the seconds until the window resets. */
  hit(key: string): number {
    const t = this.now();
    this.sweep(t);
    let w = this.hits.get(key);
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + this.windowMs };
      this.hits.set(key, w);
    }
    w.count += 1;
    return w.count > this.limit ? Math.max(1, Math.ceil((w.resetAt - t) / 1000)) : 0;
  }

  /** Forget expired windows now and then, so the map cannot grow without bound. */
  private sweep(t: number): void {
    if (t - this.lastSweep < this.windowMs) return;
    this.lastSweep = t;
    for (const [k, w] of this.hits) if (w.resetAt <= t) this.hits.delete(k);
  }
}

const FIFTEEN_MINUTES = 15 * 60 * 1000;

function buildLimiters(limits: RateLimits) {
  return {
    loginIp: new FixedWindowLimiter(limits.loginPerIp, FIFTEEN_MINUTES),
    loginUser: new FixedWindowLimiter(limits.loginPerUsername, FIFTEEN_MINUTES),
    esignIp: new FixedWindowLimiter(limits.esignPerIp, FIFTEEN_MINUTES),
    esignUser: new FixedWindowLimiter(limits.esignPerUsername, FIFTEEN_MINUTES),
    apiIp: new FixedWindowLimiter(limits.apiPerIp, 60 * 1000),
  };
}

export interface RateLimits {
  loginPerIp: number;
  loginPerUsername: number;
  esignPerIp: number;
  esignPerUsername: number;
  apiPerIp: number;
}

/** Under NODE_ENV=test the defaults are lifted so ordinary test files never trip them; the limit tests set their own. */
const TEST_LIMIT = 1_000_000;
function configuredLimits(): RateLimits {
  const test = env.NODE_ENV === 'test';
  return {
    loginPerIp: test ? TEST_LIMIT : env.RATE_LOGIN_PER_IP,
    loginPerUsername: test ? TEST_LIMIT : env.RATE_LOGIN_PER_USERNAME,
    esignPerIp: test ? TEST_LIMIT : env.RATE_ESIGN_PER_IP,
    esignPerUsername: test ? TEST_LIMIT : env.RATE_ESIGN_PER_USERNAME,
    apiPerIp: test ? TEST_LIMIT : env.RATE_API_PER_IP,
  };
}

let limiters = buildLimiters(configuredLimits());

/** Tests only: start from empty windows with the given limits (default: the configured ones). */
export function resetRateLimitsForTest(overrides: Partial<RateLimits> = {}): void {
  if (env.NODE_ENV !== 'test') throw new Error('resetRateLimitsForTest is for NODE_ENV=test only');
  limiters = buildLimiters({ ...configuredLimits(), ...overrides });
}

function refuse(scope: RateScope, by: 'ip' | 'username', ip: string | null, username: string | null, retryAfter: number): AppError {
  logger.warn({ rateLimit: { scope, by, ip, username, retryAfterSeconds: retryAfter } }, 'Rate limit refused a request');
  return new AppError('RATE_LIMITED', 'Too many attempts; wait and try again', { retryAfterSeconds: retryAfter });
}

function normalise(username: string | null | undefined): string | null {
  const u = username?.trim().toLowerCase();
  return u ? u.slice(0, 100) : null;
}

/**
 * Count one password attempt (login or e-signature) for this IP and this username. Throws RATE_LIMITED when
 * either is over its limit. Both counters advance on every attempt, so spreading guesses over usernames from
 * one IP, or over IPs against one username, is limited either way.
 */
export function assertPasswordAttemptAllowed(scope: 'login' | 'esign', ip: string | null, username: string | null | undefined): void {
  const user = normalise(username);
  const byIp = scope === 'login' ? limiters.loginIp : limiters.esignIp;
  const byUser = scope === 'login' ? limiters.loginUser : limiters.esignUser;
  const ipWait = byIp.hit(ip ?? 'unknown');
  const userWait = user ? byUser.hit(user) : 0;
  if (ipWait > 0) throw refuse(scope, 'ip', ip, user, ipWait);
  if (userWait > 0) throw refuse(scope, 'username', ip, user, userWait);
}

/** General limit for every /api/v1 request, per client IP (health and readiness probes excluded). */
export const apiRateLimit: RequestHandler = (req, _res, next) => {
  if (req.path === '/health' || req.path === '/ready') {
    next();
    return;
  }
  const wait = limiters.apiIp.hit(req.ip ?? 'unknown');
  next(wait > 0 ? refuse('api', 'ip', req.ip ?? null, null, wait) : undefined);
};

/** Login limit, before the password is checked. Reads only the username from the body. */
export const loginRateLimit: RequestHandler = (req, _res, next) => {
  const body: unknown = req.body;
  const username = typeof body === 'object' && body !== null && typeof (body as { username?: unknown }).username === 'string'
    ? (body as { username: string }).username
    : null;
  try {
    assertPasswordAttemptAllowed('login', req.ip ?? null, username);
    next();
  } catch (err) {
    next(err);
  }
};
