// One-time production setup (M10 item 3): the first System Admin, after the reference seed.
// The password comes from INITIAL_ADMIN_PASSWORD (environment only, never an argument, so it is not in the
// shell history or the process list) and must meet the password policy; the admin must change it at first
// login. Acts as SYSTEM with the reason in the audit trail. Refuses once an "admin" user exists or any active
// user already holds an admin key: later admins are created in the app by an admin.
import { sql } from 'drizzle-orm';
import { systemContext, withTransaction } from '../client';
import { AppError } from '../../core/errors';
import { assertPasswordPolicy } from '../../core/auth/password';
import { FIRST_ADMIN_USERNAME } from './roles';
import { insertFirstAdmin } from './run';

export async function bootstrapAdmin(input: { password: string | undefined }): Promise<{ userId: string; username: string }> {
  const password = input.password;
  if (!password) {
    throw new AppError('VALIDATION_FAILED', 'Set INITIAL_ADMIN_PASSWORD in the environment for this one command, then remove it');
  }
  assertPasswordPolicy(password, FIRST_ADMIN_USERNAME);

  return withTransaction(systemContext('BOOTSTRAP_ADMIN: first System Admin'), async (tx) => {
    // Serialise concurrent runs: only one first admin.
    await tx.execute(sql`LOCK TABLE core.user_roles IN SHARE ROW EXCLUSIVE MODE`);

    const named = await tx.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM core.users WHERE lower(username) = ${FIRST_ADMIN_USERNAME}`);
    if ((named.rows[0]?.n ?? 0) > 0) {
      throw new AppError('ALREADY_EXISTS', 'The first admin already exists; unlock or reset it in the app (operations.md)');
    }
    const admins = await tx.execute<{ n: number }>(sql`
      SELECT count(DISTINCT u.id)::int AS n
        FROM core.users u
        JOIN core.user_roles ur ON ur.user_id = u.id
        JOIN core.roles r ON r.id = ur.role_id AND r.is_active
        JOIN core.role_permissions rp ON rp.role_id = r.id
        JOIN core.permissions p ON p.id = rp.permission_id AND p.is_active AND p.class = 'ADMIN'
       WHERE u.is_active AND NOT u.is_system`);
    if ((admins.rows[0]?.n ?? 0) > 0) {
      throw new AppError('ALREADY_EXISTS', 'An active administrator already exists; create further admins in the app');
    }
    const role = await tx.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM core.roles WHERE code = 'SYSTEM_ADMIN' AND is_active`);
    if ((role.rows[0]?.n ?? 0) === 0) {
      throw new AppError('NOT_FOUND', 'The System Admin role is missing: run the reference seed first');
    }
    const userId = await insertFirstAdmin(tx, password);
    return { userId, username: FIRST_ADMIN_USERNAME };
  });
}
