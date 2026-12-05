// core.settings in the database (0113, review of PR #11): a direct write cannot bypass what updateSetting checks —
// declared key, value type and range, reason, group permission, and the QA countersign of a GMP-related setting.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { settingGroupPermissions } from '@albert/shared';
import '../app';
import { databaseUrl } from '../config/env';
import { runSeed } from '../db/seed/run';
import { settingDefinitions } from '../core/settings/app-settings.service';
import { createTestUser } from '../test/factories';
import { setSettingForTest } from '../test/settings';

const client = new pg.Client({ connectionString: databaseUrl });
const users: Record<string, string> = {};

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, role] of [['admin', 'SYSTEM_ADMIN'], ['fm', 'FINANCE_MANAGER'], ['qam', 'QA_MANAGER'], ['pm', 'PRODUCTION_MANAGER']] as const) {
    users[name] = await createTestUser({ username: `sdb_${name}`, roleCodes: [role] });
  }
});
afterAll(async () => {
  await client.end();
});

/** One raw transaction as `who`, with a reason (or none). */
async function write(who: string, key: string, value: string, reason: string | null = 'Direct test write') {
  await client.query('BEGIN');
  try {
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true), set_config('app.reason', $2, true)`,
      [users[who], reason ?? '']);
    await client.query(`INSERT INTO core.settings (key, value) VALUES ($1, $2::jsonb)
      ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value`, [key, value]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

describe('core.setting_rules() mirrors the settings declared in code', () => {
  it('has every declared key with its group permission and GMP flag, and nothing else', async () => {
    const { rows } = await client.query<{ key: string; permission: string; gmp: boolean }>(
      'SELECT key, permission, gmp FROM core.setting_rules() ORDER BY key');
    const declared = settingDefinitions()
      .map((d) => ({ key: d.key, permission: settingGroupPermissions[d.group], gmp: d.gmp }))
      .sort((a, b) => a.key.localeCompare(b.key));
    expect(rows).toEqual(declared);
  });
});

describe('a direct write to core.settings', () => {
  it('is accepted for a valid value, with a reason, by a holder of the group key', async () => {
    await write('fm', 'purch.invoice.price_tolerance_pct', '5');
    await write('admin', 'purch.po.allow_without_pr', 'true');
    await write('fm', 'purch.rfq.min_value', '{"amount":"75.50"}');
    await write('fm', 'purch.rfq.min_value', 'null');
    await write('fm', 'fin.opening_date', '"2026-11-30"');
    await write('fm', 'fin.credit_note_threshold', '"12.50"');
  });

  it('refuses an undeclared key, a wrong type or range, and a missing reason', async () => {
    await expect(write('admin', 'test.unknown_key', '1')).rejects.toThrow(/not a declared setting/);
    await expect(write('fm', 'purch.invoice.price_tolerance_pct', '21')).rejects.toThrow(/invalid value/);
    await expect(write('fm', 'purch.invoice.price_tolerance_pct', '"5"')).rejects.toThrow(/invalid value/);
    await expect(write('fm', 'fin.rate.max_age_days', '1.5')).rejects.toThrow(/invalid value/);
    await expect(write('admin', 'purch.po.allow_without_pr', '"yes"')).rejects.toThrow(/invalid value/);
    await expect(write('fm', 'fin.credit_note_threshold', '"12.501"')).rejects.toThrow(/invalid value/);
    await expect(write('fm', 'fin.opening_date', '"2026-02-30"')).rejects.toThrow(/invalid value/);
    await expect(write('fm', 'purch.rfq.min_value', '{"amount":"75","extra":1}')).rejects.toThrow(/invalid value/);
    await expect(write('admin', 'company.name', '""')).rejects.toThrow(/invalid value/);
    await expect(write('fm', 'purch.invoice.price_tolerance_pct', '5', null)).rejects.toThrow(/with a reason/);
  });

  it('refuses a user without the group key', async () => {
    await expect(write('admin', 'purch.invoice.price_tolerance_pct', '5')).rejects.toThrow(/FORBIDDEN/);
    await expect(write('fm', 'prod.mrp.lead_days', '10')).rejects.toThrow(/FORBIDDEN/);
  });

  it('refuses a GMP-related setting without a QA countersign in the same transaction, even from a QA Manager', async () => {
    await expect(write('pm', 'prod.packaging.tolerance_pct', '1')).rejects.toThrow(/COUNTERSIGN_REQUIRED/);
    await expect(write('qam', 'purch.grn.min_shelf_life_pct', '10')).rejects.toThrow(/COUNTERSIGN_REQUIRED/);
    await expect(write('admin', 'company.name', '"Direct name"')).rejects.toThrow(/COUNTERSIGN_REQUIRED/);
    // Through the service with an independent countersign it is accepted.
    await setSettingForTest('prod.packaging.tolerance_pct', 1);
    const { rows } = await client.query(`SELECT value FROM core.settings WHERE key = 'prod.packaging.tolerance_pct'`);
    expect(rows).toEqual([{ value: 1 }]);
  });
});
