// Company settings (docs/architecture.md §5 core.settings). Each module declares its settings in code with
// a Zod schema and a default (registerSetting); only declared keys can be read or written, and every value
// is validated. Changes need a reason, recorded in the audit log.
import { and, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { settingGroupPermissions, type SettingDto, type SettingGroup, type SettingInput, type SettingType, type UpdateSettingRequest } from '@albert/shared';
import { db, withTransaction, type Queryable } from '../../db/client';
import { settings } from '../../db/schema/core';
import { AppError } from '../errors';
import { txContext, type AuthContext, type RequestMeta } from '../auth/auth.service';
import { permissionKeysForUser } from '../auth/auth.repo';
import { recordSignature, verifyWitness } from '../esign/esign.service';

interface SettingDefinition<T> {
  key: string;
  description: string;
  schema: z.ZodType<T>;
  defaultValue: T;
  group: SettingGroup;
  type: SettingType;
  input?: SettingInput;
  gmp?: boolean;
}

const registry = new Map<string, SettingDefinition<unknown>>();

/** Declare a setting (once, at start-up). Key format: <module>.<name>, e.g. purch.grn_tolerance_pct. */
export function registerSetting<T>(def: SettingDefinition<T>): void {
  if (!/^[a-z]+(\.[a-z_]+)+$/.test(def.key)) throw new Error(`Bad setting key ${def.key}`);
  if (registry.has(def.key)) throw new Error(`Setting ${def.key} is already registered`);
  def.schema.parse(def.defaultValue);
  registry.set(def.key, def as SettingDefinition<unknown>);
}

/** The declared settings: key, group and GMP flag (tests compare them with core.setting_rules(), 0113). */
export function settingDefinitions(): { key: string; group: SettingGroup; gmp: boolean }[] {
  return [...registry.values()].map((def) => ({ key: def.key, group: def.group, gmp: def.gmp ?? false }));
}

/** Read a setting in a service (inside its transaction, so it sees the same snapshot). */
export async function getSetting<T>(q: Queryable, companyId: string, key: string): Promise<T> {
  const def = registry.get(key);
  if (!def) throw new Error(`Setting ${key} is not registered`);
  const [row] = await q
    .select({ value: sql<string>`${settings.value}::text` })
    .from(settings)
    .where(and(eq(settings.companyId, companyId), eq(settings.key, key)));
  return (row ? def.schema.parse(JSON.parse(row.value)) : def.defaultValue) as T;
}

function settingDto(def: SettingDefinition<unknown>, value: unknown, isDefault: boolean): SettingDto {
  const { key, group, type, description, defaultValue } = def;
  const input = def.input ?? (typeof defaultValue === 'boolean' ? 'BOOLEAN' : typeof defaultValue === 'number' ? 'NUMBER' : 'TEXT');
  return { key, group, type, description, value, defaultValue, isDefault, input, requiresCountersign: def.gmp ?? false };
}

export async function listSettings(auth: AuthContext): Promise<SettingDto[]> {
  const rows = await db.select({ key: settings.key, value: sql<string>`${settings.value}::text` })
    .from(settings).where(eq(settings.companyId, auth.companyId));
  const stored = new Map(rows.map((r) => [r.key, r.value]));
  return [...registry.values()]
    .filter((def) => auth.permissions.has(settingGroupPermissions[def.group]))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((def) => {
      const value = stored.get(def.key);
      return settingDto(def, value === undefined ? def.defaultValue : def.schema.parse(JSON.parse(value)), value === undefined);
    });
}

export async function updateSetting(auth: AuthContext, key: string, input: UpdateSettingRequest, meta: RequestMeta): Promise<SettingDto> {
  const def = registry.get(key);
  if (!def) throw new AppError('NOT_FOUND', `Unknown setting ${key}`);
  if (!auth.permissions.has(settingGroupPermissions[def.group])) {
    throw new AppError('FORBIDDEN', 'You cannot edit settings in this group');
  }
  const parsed = def.schema.safeParse(input.value);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', `Invalid value for ${key}`, parsed.error.flatten());
  }
  if (def.gmp && !input.countersign) throw new AppError('COUNTERSIGN_REQUIRED', 'This setting needs a QA Manager countersign');
  if (def.gmp && input.countersign?.meaning !== 'APPROVED') throw new AppError('ESIGN_FAILED', 'Countersign as APPROVED');
  const proof = def.gmp && input.countersign
    ? await verifyWitness(auth, input.countersign, meta, JSON.stringify([key, parsed.data, input.reason]))
    : undefined;
  const jsonValue = parsed.data === null ? sql`'null'::jsonb` : parsed.data;
  await withTransaction(txContext(auth, input.reason), async (tx) => {
    if (proof && !(await permissionKeysForUser(tx, proof.userId)).includes('qa.settings.countersign')) {
      throw new AppError('FORBIDDEN', 'The countersigner needs QA settings countersign permission');
    }
    const [row] = await tx
      .insert(settings)
      // A JSON null (e.g. purch.rfq.min_value cleared) is written as jsonb 'null', not SQL NULL (the column is NOT NULL).
      .values({ key, value: jsonValue })
      .onConflictDoUpdate({ target: [settings.companyId, settings.key], set: { value: jsonValue } })
      .returning({ id: settings.id });
    if (proof) await recordSignature(tx, proof, { table: 'core.settings', id: row!.id }, ['APPROVED']);
  });
  return settingDto(def, parsed.data, false);
}
