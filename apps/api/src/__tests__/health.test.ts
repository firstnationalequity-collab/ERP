// M10 item 4: liveness (/health) and readiness (/ready: database, migrations, pg-boss).
import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import { createApp } from '../app';
import { databaseUrl } from '../config/env';

const client = new pg.Client({ connectionString: databaseUrl });
const ready = createApp({ readiness: { jobsRunning: () => true } });

beforeAll(async () => {
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

describe('GET /api/v1/health', () => {
  it('returns ok without a login and is never cached', async () => {
    const res = await request(createApp()).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns the standard error shape for unknown routes', async () => {
    const res = await request(createApp()).get('/api/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

describe('GET /api/v1/ready', () => {
  it('is ready when the database answers, every migration is applied and pg-boss runs', async () => {
    const res = await request(ready).get('/api/v1/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', ready: true, checks: { database: 'ok', migrations: 'ok', jobs: 'ok' } });
  });

  it('is not ready (503) while pg-boss is not running', async () => {
    const res = await request(createApp({ readiness: { jobsRunning: () => false } })).get('/api/v1/ready');
    expect(res.status).toBe(503);
    expect(res.body.checks).toEqual({ database: 'ok', migrations: 'ok', jobs: 'fail' });
  });

  it('is not ready (503) while a migration of this build is not applied, or the database has one this build lacks', async () => {
    const { rows } = await client.query<{ name: string; applied_at: Date }>(
      'SELECT name, applied_at FROM core.schema_migrations ORDER BY name DESC LIMIT 1',
    );
    const last = rows[0]!;
    await client.query('DELETE FROM core.schema_migrations WHERE name = $1', [last.name]);
    try {
      const res = await request(ready).get('/api/v1/ready');
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ status: 'not_ready', checks: { database: 'ok', migrations: 'fail' }, pendingMigrations: 1, unknownMigrations: 0 });
    } finally {
      await client.query('INSERT INTO core.schema_migrations (name, applied_at) VALUES ($1, $2)', [last.name, last.applied_at]);
    }
    await client.query("INSERT INTO core.schema_migrations (name) VALUES ('9999_from_a_newer_build.sql')");
    try {
      const res = await request(ready).get('/api/v1/ready');
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ pendingMigrations: 0, unknownMigrations: 1 });
    } finally {
      await client.query("DELETE FROM core.schema_migrations WHERE name = '9999_from_a_newer_build.sql'");
    }
    expect((await request(ready).get('/api/v1/ready')).status).toBe(200);
  });
});
