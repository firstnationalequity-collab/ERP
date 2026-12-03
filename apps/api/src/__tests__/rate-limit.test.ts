// M10 item 2: rate limits on login and e-signatures (per IP and per username) and on the whole API (per IP).
// Refusals are 429 RATE_LIMITED with Retry-After, are logged without the password, and are counted before the
// password is checked (a refused attempt never reaches the lockout counter).
import request from 'supertest';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { databaseUrl } from '../config/env';
import { logger } from '../core/logger';
import { FixedWindowLimiter, resetRateLimitsForTest } from '../core/rate-limit';
import { verifySignature, verifyWitness } from '../core/esign/esign.service';
import { authenticateToken, login } from '../core/auth/auth.service';
import { runSeed } from '../db/seed/run';
import { createTestUser, TEST_PASSWORD } from '../test/factories';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const SECRET_GUESS = 'Guess-Password-77';

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  await createTestUser({ username: 'rl.alice' });
  await createTestUser({ username: 'rl.bob' });
  await createTestUser({ username: 'rl.carol' });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetRateLimitsForTest();
});

afterAll(async () => {
  await client.end();
});

async function failedAttempts(username: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>('SELECT failed_attempts AS n FROM core.users WHERE username = $1', [username]);
  return rows[0]!.n;
}

function loggedText(spy: ReturnType<typeof vi.spyOn>): string {
  return JSON.stringify(spy.mock.calls);
}

describe('fixed window', () => {
  it('allows the limit, refuses the next with the seconds left, and opens again after the window', () => {
    let now = 0;
    const l = new FixedWindowLimiter(2, 60_000, () => now);
    expect(l.hit('k')).toBe(0);
    expect(l.hit('k')).toBe(0);
    expect(l.hit('k')).toBe(60);
    now = 45_000;
    expect(l.hit('k')).toBe(15);
    expect(l.hit('other')).toBe(0);
    now = 60_000;
    expect(l.hit('k')).toBe(0);
  });
});

describe('login', () => {
  it('per username: refuses the attempt after the limit with 429 + Retry-After, before the password is checked', async () => {
    resetRateLimitsForTest({ loginPerUsername: 3 });
    const warn = vi.spyOn(logger, 'warn');
    for (let i = 0; i < 3; i += 1) {
      const res = await request(app).post('/api/v1/core/auth/login').send({ username: 'rl.alice', password: SECRET_GUESS });
      expect(res.status).toBe(401);
    }
    expect(await failedAttempts('rl.alice')).toBe(3);
    const refused = await request(app).post('/api/v1/core/auth/login').send({ username: 'RL.Alice', password: TEST_PASSWORD });
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    // Not counted toward the lockout: the password was never checked.
    expect(await failedAttempts('rl.alice')).toBe(3);
    // Logged with the username, without the password.
    const text = loggedText(warn);
    expect(text).toContain('rl.alice');
    expect(text).not.toContain(SECRET_GUESS);
    expect(text).not.toContain(TEST_PASSWORD);
    // Another username from the same IP is not affected.
    expect((await request(app).post('/api/v1/core/auth/login').send({ username: 'rl.bob', password: TEST_PASSWORD })).status).toBe(200);
  });

  it('per IP: spraying many usernames from one IP is refused', async () => {
    resetRateLimitsForTest({ loginPerIp: 4 });
    const names = ['u1', 'u2', 'u3', 'u4'];
    for (const username of names) {
      expect((await request(app).post('/api/v1/core/auth/login').send({ username, password: SECRET_GUESS })).status).toBe(401);
    }
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: 'rl.bob', password: TEST_PASSWORD });
    expect(res.status).toBe(429);
  });
});

describe('e-signatures', () => {
  const meta = { ip: '10.1.1.1', userAgent: 'vitest' };
  const sign = (password: string) => ({ password, meaning: 'APPROVED' as const, reason: 'rate limit test' });

  it('per signer: refuses after the limit, before the password is checked', async () => {
    resetRateLimitsForTest({ esignPerUsername: 2 });
    const tokens = await login({ username: 'rl.carol', password: TEST_PASSWORD }, meta);
    const carol = await authenticateToken(tokens.accessToken);
    await verifySignature(carol, sign(TEST_PASSWORD), meta);
    await expect(verifySignature(carol, sign(SECRET_GUESS), meta)).rejects.toMatchObject({ code: 'ESIGN_FAILED' });
    const before = await failedAttempts('rl.carol');
    await expect(verifySignature(carol, sign(TEST_PASSWORD), meta)).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    expect(await failedAttempts('rl.carol')).toBe(before);
  });

  it('per witness username and per IP: guessing witness passwords is limited', async () => {
    resetRateLimitsForTest({ esignPerIp: 3 });
    const tokens = await login({ username: 'rl.bob', password: TEST_PASSWORD }, meta);
    const bob = await authenticateToken(tokens.accessToken);
    const warn = vi.spyOn(logger, 'warn');
    for (const username of ['w1', 'w2', 'w3']) {
      await expect(verifyWitness(bob, { username, ...sign(SECRET_GUESS) }, meta)).rejects.toMatchObject({ code: 'ESIGN_FAILED' });
    }
    await expect(verifyWitness(bob, { username: 'rl.alice', ...sign(SECRET_GUESS) }, meta)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(loggedText(warn)).not.toContain(SECRET_GUESS);
  });
});

describe('general API limit', () => {
  it('refuses requests over the per-IP limit; health and readiness probes are never limited', async () => {
    resetRateLimitsForTest({ apiPerIp: 2 });
    expect((await request(app).get('/api/v1/nope')).status).toBe(404);
    expect((await request(app).get('/api/v1/nope')).status).toBe(404);
    const refused = await request(app).get('/api/v1/nope');
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
    expect((await request(app).get('/api/v1/health')).status).toBe(200);
  });
});
