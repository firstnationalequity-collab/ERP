// M10 item 1: security headers, CORS, body limits, error redaction, refresh-cookie flags.
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { AppError, errorHandler } from '../core/errors';
import { refreshCookieOptions } from '../core/auth/auth.routes';
import { httpLogger } from '../core/logger';

const ALLOWED = 'https://erp.example.com';
const app = createApp({ corsOrigins: [ALLOWED] });

describe('security headers', () => {
  it('sends a deny-all CSP, no framing, nosniff, no referrer and no X-Powered-By on API responses', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.headers['content-security-policy']).toBe("default-src 'none';frame-ancestors 'none';base-uri 'none';form-action 'none'");
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('gives every response a request id, and keeps a well-formed one from the proxy', async () => {
    const fresh = await request(app).get('/api/v1/health');
    expect(fresh.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const passed = await request(app).get('/api/v1/health').set('X-Request-Id', 'nginx-0123456789abcdef');
    expect(passed.headers['x-request-id']).toBe('nginx-0123456789abcdef');
    const junk = await request(app).get('/api/v1/health').set('X-Request-Id', '<script>');
    expect(junk.headers['x-request-id']).not.toBe('<script>');
  });
});

describe('CORS', () => {
  it('allows the configured origin with credentials', async () => {
    const res = await request(app).options('/api/v1/core/auth/login').set('Origin', ALLOWED).set('Access-Control-Request-Method', 'POST');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('refuses any other origin before a handler runs (403, no CORS headers)', async () => {
    const res = await request(app).post('/api/v1/core/auth/login').set('Origin', 'https://evil.example').send({ username: 'x', password: 'y' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('lets requests without an Origin header (probes, same-origin GETs) through', async () => {
    expect((await request(app).get('/api/v1/health')).status).toBe(200);
  });
});

describe('request bodies', () => {
  it('refuses a JSON body over the limit with PAYLOAD_TOO_LARGE (413)', async () => {
    const res = await request(app)
      .post('/api/v1/core/auth/login')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ username: 'x', password: 'p'.repeat(1_100_000) }));
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('refuses malformed JSON with MALFORMED_BODY and never echoes the body', async () => {
    const res = await request(app).post('/api/v1/core/auth/login').set('Content-Type', 'application/json').send('{"password":"Secret-123", oops');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MALFORMED_BODY');
    expect(JSON.stringify(res.body)).not.toContain('Secret-123');
  });
});

describe('error responses never carry a stack trace or SQL', () => {
  const failing = express();
  failing.use(httpLogger);
  failing.get('/plain', () => {
    throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
  });
  failing.get('/sql', () => {
    // What node-postgres throws for a broken query: message, SQL position, detail, hint, routine.
    throw Object.assign(new Error('relation "core.userz" does not exist'), {
      code: '42P01',
      position: '15',
      detail: 'SELECT password_hash FROM core.userz WHERE id = $1',
      routine: 'parserOpenTable',
    });
  });
  failing.get('/app', () => {
    throw new AppError('LOT_NOT_APPROVED', 'Lot ML26-00001 is not approved');
  });
  failing.use(errorHandler);

  it.each(['/plain', '/sql'])('%s → 500 INTERNAL_ERROR with only a request id', async (path) => {
    const res = await request(failing).get(path);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong', details: { requestId: res.headers['x-request-id'] } } });
    // The random request id is checked above; leave it out so a UUID that happens to contain "5432" cannot match.
    const text = JSON.stringify({ ...res.body.error, details: undefined });
    for (const leak of ['ECONNREFUSED', '5432', 'relation', 'SELECT', 'password_hash', 'parserOpenTable', 'at ', '.ts:']) {
      expect(text).not.toContain(leak);
    }
  });

  it('a business refusal keeps its code and message', async () => {
    const res = await request(failing).get('/app');
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'LOT_NOT_APPROVED', message: 'Lot ML26-00001 is not approved' });
  });
});

describe('refresh cookie', () => {
  it('is httpOnly, SameSite=Strict, scoped to the auth path, and Secure in production', () => {
    expect(refreshCookieOptions(true)).toMatchObject({ httpOnly: true, secure: true, sameSite: 'strict', path: '/api/v1/core/auth' });
  });

  it('is not Secure only outside production (local http)', () => {
    expect(refreshCookieOptions(false)).toMatchObject({ httpOnly: true, secure: false, sameSite: 'strict' });
  });
});
