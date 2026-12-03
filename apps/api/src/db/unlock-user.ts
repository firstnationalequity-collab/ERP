// Entry point: scripts/unlock-user.sh <username> "<reason>"   (or node dist/unlock-user.js <username> "<reason>")
// Server access only (owner 03-12, M10): unlocks one locked user, as SYSTEM, with the reason in the audit trail
// and the authentication log (core/auth unlockUserFromServer). Prints no password, hash or connection string.
import { pool } from './client';
import { unlockUserFromServer } from '../core/auth/auth.service';

async function main(): Promise<void> {
  const [username, ...reasonWords] = process.argv.slice(2);
  const result = await unlockUserFromServer({ username, reason: reasonWords.join(' ') });
  console.log(
    [
      `Unlocked user "${result.username}" (id ${result.userId}); failed attempts reset to 0.`,
      'Recorded in the audit trail and the authentication log as SYSTEM, with your reason.',
      ...(result.isActive ? [] : ['Note: this user is deactivated, so they still cannot sign in.']),
    ].join('\n'),
  );
  await pool.end();
}

main().catch(async (err: unknown) => {
  console.error(err instanceof Error ? err.message : 'Unlock failed');
  await pool.end();
  process.exit(1);
});
