// Entry point: INITIAL_ADMIN_PASSWORD=... pnpm --filter @albert/api bootstrap:admin   (or node dist/bootstrap-admin.js)
// One-time: creates the first System Admin "admin" (see db/seed/bootstrap-admin.ts). Prints no password, hash
// or connection string.
import { env } from '../config/env';
import { pool } from './client';
import { bootstrapAdmin } from './seed/bootstrap-admin';

async function main(): Promise<void> {
  const { username } = await bootstrapAdmin({ password: env.INITIAL_ADMIN_PASSWORD });
  console.log(
    [
      `First admin created: username "${username}", System Admin role, password change required at first login.`,
      'Recorded in the audit trail as SYSTEM. Remove INITIAL_ADMIN_PASSWORD from the environment now.',
    ].join('\n'),
  );
  await pool.end();
}

main().catch(async (err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  await pool.end();
  process.exit(1);
});
