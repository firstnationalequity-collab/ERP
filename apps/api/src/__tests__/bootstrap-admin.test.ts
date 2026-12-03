// M10 item 3: production reference seed (no user, no password) and the one-time first-admin bootstrap.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl } from '../config/env';
import { runSeed } from '../db/seed/run';
import { bootstrapAdmin } from '../db/seed/bootstrap-admin';
import { createTestUser } from '../test/factories';

const client = new pg.Client({ connectionString: databaseUrl });
const PASSWORD = 'First-Boot-2026x';

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await client.query<Record<string, unknown>>(sql, params);
  return Number(Object.values(rows[0] ?? {})[0] ?? 0);
}

beforeAll(async () => {
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

describe('reference seed', () => {
  it('refuses a password: the reference seed never creates a user', async () => {
    await expect(runSeed({ nodeEnv: 'production', referenceOnly: true, initialAdminPassword: PASSWORD })).rejects.toThrow(/bootstrap-admin/);
    expect(await count('SELECT count(*) FROM core.permissions')).toBe(0);
  });

  it('bootstrap refuses before the reference data exists (no System Admin role yet)', async () => {
    await expect(bootstrapAdmin({ password: PASSWORD })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('runs in production without INITIAL_ADMIN_PASSWORD: roles, keys, series and rules, and no human user', async () => {
    const report = await runSeed({ nodeEnv: 'production', referenceOnly: true });
    expect(report.adminCreated).toBe(false);
    expect(report.adminSkipped).toBe('reference data only');
    expect(report.rolesCreated).toContain('SYSTEM_ADMIN');
    expect(await count('SELECT count(*) FROM core.permissions')).toBeGreaterThan(0);
    expect(await count('SELECT count(*) FROM core.number_series')).toBeGreaterThan(0);
    expect(await count('SELECT count(*) FROM core.approval_rules')).toBeGreaterThan(0);
    expect(await count('SELECT count(*) FROM core.users WHERE NOT is_system')).toBe(0);
    expect(await count('SELECT count(*) FROM core.user_credentials')).toBe(0);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const before = await count('SELECT count(*) FROM core.audit_log');
    const report = await runSeed({ nodeEnv: 'production', referenceOnly: true });
    expect(report.rolesCreated).toEqual([]);
    expect(report.seriesCreated).toEqual([]);
    expect(await count('SELECT count(*) FROM core.audit_log')).toBe(before);
  });
});

describe('first-admin bootstrap', () => {
  it('refuses without INITIAL_ADMIN_PASSWORD, and a password that breaks the policy', async () => {
    await expect(bootstrapAdmin({ password: undefined })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(bootstrapAdmin({ password: 'short' })).rejects.toMatchObject({ code: 'PASSWORD_POLICY' });
    await expect(bootstrapAdmin({ password: 'Xadmin12345' })).rejects.toMatchObject({ code: 'PASSWORD_POLICY' });
    expect(await count("SELECT count(*) FROM core.users WHERE username = 'admin'")).toBe(0);
  });

  it('creates "admin": System Admin only, forced change at first login, audited as SYSTEM with the reason, no hash in the audit log', async () => {
    const { username } = await bootstrapAdmin({ password: PASSWORD });
    expect(username).toBe('admin');
    const { rows } = await client.query<{ must_change_password: boolean; roles: string[] }>(`
      SELECT u.must_change_password, array_agg(r.code ORDER BY r.code) AS roles
        FROM core.users u JOIN core.user_roles ur ON ur.user_id = u.id JOIN core.roles r ON r.id = ur.role_id
       WHERE u.username = 'admin' GROUP BY u.must_change_password`);
    expect(rows[0]).toEqual({ must_change_password: true, roles: ['SYSTEM_ADMIN'] });
    expect(await count(`SELECT count(*) FROM core.audit_log WHERE table_name = 'core.users' AND changed_by = 1 AND reason LIKE 'BOOTSTRAP_ADMIN%'`)).toBeGreaterThan(0);
    expect(await count(`SELECT count(*) FROM core.audit_log WHERE new_data::text LIKE '%$argon2%' OR old_data::text LIKE '%$argon2%'`)).toBe(0);
  });

  it('is one-time: refused once "admin" exists', async () => {
    await expect(bootstrapAdmin({ password: PASSWORD })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    expect(await count("SELECT count(*) FROM core.users WHERE username = 'admin'")).toBe(1);
  });

  it('is refused while any other active administrator exists, even if "admin" was renamed', async () => {
    await client.query(`UPDATE core.users SET username = 'it.admin1' WHERE username = 'admin'`);
    await createTestUser({ username: 'it.admin2', roleCodes: ['SYSTEM_ADMIN'] });
    await expect(bootstrapAdmin({ password: PASSWORD })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    expect(await count("SELECT count(*) FROM core.users WHERE username = 'admin'")).toBe(0);
  });
});
