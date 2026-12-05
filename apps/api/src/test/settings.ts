// Test-only: change a company setting the way the app does (updateSetting: group permission, reason, and the QA
// countersign of a GMP-related setting), so the core.settings guards (0113) apply as in production.
import { settingGroupPermissions, type PermissionKey, type UpdateSettingRequest } from '@albert/shared';
import '../app';
import { systemContext, withTransaction } from '../db/client';
import { permissionKeysForUser } from '../core/auth/auth.repo';
import type { AuthContext } from '../core/auth/auth.service';
import { settingDefinitions, updateSetting } from '../core/settings/app-settings.service';
import { createTestUser, TEST_PASSWORD } from './factories';

const groupRole = { SYSTEM: 'SYSTEM_ADMIN', FINANCE: 'FINANCE_MANAGER', QUALITY: 'QA_MANAGER', PRODUCTION: 'PRODUCTION_MANAGER' } as const;
const users = new Map<string, Promise<AuthContext>>();
const run = `${process.pid}_${Date.now().toString(36)}`;

function userWith(role: string, label: string): Promise<AuthContext> {
  const key = `${role}:${label}`;
  if (!users.has(key)) {
    users.set(key, (async () => {
      const username = `setting_${label}_${run}`;
      const userId = await createTestUser({ username, roleCodes: [role] });
      const permissions = new Set<PermissionKey>(await withTransaction(systemContext('test fixture'), (tx) => permissionKeysForUser(tx, userId)));
      return { userId, companyId: '1', sessionId: '0', username, mustChangePassword: false, passwordExpired: false, permissions };
    })());
  }
  return users.get(key)!;
}

export async function setSettingForTest(key: string, value: UpdateSettingRequest['value'], reason = 'Test setting'): Promise<void> {
  const def = settingDefinitions().find((d) => d.key === key);
  if (!def) throw new Error(`Setting ${key} is not registered`);
  const editor = await userWith(groupRole[def.group], def.group.toLowerCase());
  if (!editor.permissions.has(settingGroupPermissions[def.group])) throw new Error(`${groupRole[def.group]} cannot edit ${key}`);
  const countersign = def.gmp
    ? { username: (await userWith('QA_MANAGER', 'countersign')).username, password: TEST_PASSWORD, meaning: 'APPROVED' as const, reason: 'Test countersign' }
    : undefined;
  await updateSetting(editor, key, { value, reason, countersign }, { ip: null, userAgent: 'vitest' });
}
