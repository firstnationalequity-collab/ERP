// Test-only lot fixtures that use the moves the system allows (rule 1; 0037). A material lot is never walked
// UNDER_TEST → APPROVED / REJECTED by raw SQL: that needs a QC disposition, which needs a real sample (and the sample
// takes stock). So a fixture that needs:
//  - an APPROVED material lot creates it for an item with qc_required = false (created APPROVED at GRN, answer 4);
//  - a REJECTED material lot takes such a lot APPROVED → HOLD (QA, qa.lot.hold) → REJECTED by a QC Manager's
//    disposition with their own e-signature on the lot (rejectLotForTest), exactly the rows the service writes.
//  - any other move (e.g. → HOLD, FG UNDER_TEST → RELEASED before M7 builds QA release) uses moveLotForTest(): each
//    step is made by a user holding the key inv.lot_moves() names for it (0042), with their e-signature when the move
//    needs one — the rows core/transition writes. Moves that need a decision record (QC disposition, QA rejection,
//    disposal witness) are refused there, as in production.
import { sql } from 'drizzle-orm';
import { withTransaction } from '../db/client';
import { createTestUser } from './factories';

/** An active user holding `key` (a fixture user with a role that holds it is created once if none exists). */
async function holderOf(key: string): Promise<string> {
  return withTransaction({ userId: '1', companyId: '1' }, async (tx) => {
    const found = await tx.execute<{ id: string }>(sql`
      SELECT u.id FROM core.users u WHERE u.is_active AND NOT u.is_system AND core.user_holds_key(u.id, ${key}) ORDER BY u.id LIMIT 1`);
    if (found.rows[0]) return found.rows[0].id;
    const role = await tx.execute<{ code: string }>(sql`
      SELECT r.code FROM core.roles r JOIN core.role_permissions rp ON rp.role_id = r.id JOIN core.permissions p ON p.id = rp.permission_id
       WHERE p.key = ${key} AND r.is_active ORDER BY r.id LIMIT 1`);
    if (!role.rows[0]) throw new Error(`moveLotForTest: no role holds ${key}`);
    return `role:${role.rows[0].code}`;
  }).then(async (r) => (r.startsWith('role:') ? createTestUser({ username: `fixture.${key}`.slice(0, 40), roleCodes: [r.slice(5)] }) : r));
}

/** Walk a lot through `path`, each step by a holder of that move's key (0042 inv.lot_moves()). */
export async function moveLotForTest(lotId: string, ...path: string[]): Promise<void> {
  for (const to of path) {
    const move = await withTransaction({ userId: '1', companyId: '1' }, async (tx) => {
      const { rows } = await tx.execute<{ from_status: string; permission_key: string; esign_meaning: string | null }>(sql`
        SELECT l.status AS from_status, m.permission_key, m.esign_meaning
          FROM inv.lots l JOIN inv.lot_moves() m ON m.from_status = l.status AND m.to_status = ${to} AND m.scope IN (inv.lot_scope(l.id), 'ANY')
         WHERE l.id = ${lotId}`);
      return rows[0];
    });
    if (!move) throw new Error(`moveLotForTest: lot ${lotId} has no allowed move to ${to}`);
    const actor = move.permission_key === 'SYSTEM' ? '1' : await holderOf(move.permission_key);
    await withTransaction({ userId: actor, companyId: '1' }, async (tx) => {
      let esignId: string | null = null;
      if (move.esign_meaning) {
        const { rows } = await tx.execute<{ id: string }>(sql`
          INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, record_table, record_id)
          SELECT u.id, u.username, u.full_name, ${move.esign_meaning}, 'Test fixture', 'inv.lots', ${lotId} FROM core.users u WHERE u.id = ${actor}
          RETURNING id`);
        esignId = rows[0]!.id;
      }
      await tx.execute(history(lotId, move.from_status, to, actor, esignId));
      await tx.execute(sql`UPDATE inv.lots SET status = ${to} WHERE id = ${lotId}`);
    });
  }
}

const history = (lotId: string, from: string, to: string, actor: string, esignId: string | null = null, reason = 'Test fixture') =>
  sql`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id, esign_id, reason)
      VALUES ('inv.lots', ${lotId}, ${from}, ${to}, ${actor}, ${esignId}, ${reason})`;

/** APPROVED (or HOLD) material lot → REJECTED: QA holds it, then the QC Manager rejects it with an e-signature. */
export async function rejectLotForTest(lotId: string, people: { qaUserId: string; qcManagerUserId: string }): Promise<void> {
  const reason = 'Rejected in a test fixture';
  await withTransaction({ userId: people.qaUserId, companyId: '1' }, async (tx) => {
    const { rows } = await tx.execute<{ status: string }>(sql`SELECT status FROM inv.lots WHERE id = ${lotId} FOR UPDATE`);
    const status = rows[0]?.status;
    if (status === 'HOLD') return;
    if (status !== 'APPROVED') throw new Error(`rejectLotForTest: lot ${lotId} is ${status}; start from an APPROVED lot`);
    await tx.execute(history(lotId, 'APPROVED', 'HOLD', people.qaUserId, null, 'Held in a test fixture'));
    await tx.execute(sql`UPDATE inv.lots SET status = 'HOLD' WHERE id = ${lotId}`);
  });
  await withTransaction({ userId: people.qcManagerUserId, companyId: '1' }, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, record_table, record_id)
      SELECT u.id, u.username, u.full_name, 'REJECTED', ${reason}, 'inv.lots', ${lotId} FROM core.users u WHERE u.id = ${people.qcManagerUserId}
      RETURNING id`);
    const esignId = rows[0]!.id;
    // 0038: a HOLD rejection names its reason category and describes what was found.
    await tx.execute(sql`INSERT INTO qc.dispositions (lot_id, from_status, decision, reason, reject_category, reject_description, esign_id)
      VALUES (${lotId}, 'HOLD', 'REJECTED', ${reason}, 'OTHER', 'Test fixture: rejected after a QA hold', ${esignId})`);
    await tx.execute(history(lotId, 'HOLD', 'REJECTED', people.qcManagerUserId, esignId, reason));
    await tx.execute(sql`UPDATE inv.lots SET status = 'REJECTED' WHERE id = ${lotId}`);
  });
}
