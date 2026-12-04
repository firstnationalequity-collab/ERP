// Entry point for `pnpm db:seed:reference` / `node dist/seed-reference.js` (production and staging).
// Reference data only: permissions, roles, number series, approval rules, placeholder chart / posting rules /
// tax codes, landed-cost types. Creates no user and reads no password (the first admin: bootstrap-admin).
// Idempotent; acts as SYSTEM. Safe to re-run after every deploy that adds permission keys.
import { env } from '../config/env';
import { pool } from './client';
import { runSeed } from './seed/run';

async function main(): Promise<void> {
  const report = await runSeed({ nodeEnv: env.NODE_ENV, referenceOnly: true });
  console.log(
    [
      `Permissions: ${report.permissionsCreated} created, ${report.permissionsUpdated} updated, ${report.permissionsDeactivated} deactivated`,
      `Roles created: ${report.rolesCreated.length ? report.rolesCreated.join(', ') : 'none'}`,
      `Keys added to existing roles: ${Object.keys(report.keysAdded).length ? Object.entries(report.keysAdded).map(([r, k]) => `\n  ${r}: ${k.join(', ')}`).join('') : 'none'}`,
      `Number series created: ${report.seriesCreated.length ? report.seriesCreated.join(', ') : 'none'}`,
      `Approval rules created: ${report.approvalRulesCreated.length ? report.approvalRulesCreated.join(', ') : 'none'}`,
      `Approval rules replaced (old default): ${report.approvalRulesReplaced.length ? report.approvalRulesReplaced.join(', ') : 'none'}`,
      `PLACEHOLDER accounts created: ${report.accountsCreated.length}, posting rules: ${report.postingRulesCreated.length}, tax codes: ${report.taxCodesCreated.length}`,
      `Landed-cost charge types created: ${report.landedCostTypesCreated.length}`,
      'No user created. First admin: run bootstrap-admin once (docs/operations.md).',
    ].join('\n'),
  );
  await pool.end();
}

main().catch(async (err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  await pool.end();
  process.exit(1);
});
