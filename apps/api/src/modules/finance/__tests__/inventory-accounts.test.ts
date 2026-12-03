// Core enhancement 1 (owner 03-12-2026; 0074): inventory control account per item category. Every stock journal takes
// the category's mapped account; an unmapped category refuses; a remap is e-signed and moves the category's stock value
// by an INVENTORY_RECLASS journal (posted history unchanged); postings dated before the remap are refused; a reversal
// after a remap lands on the current account; the valuation reconciles per account. Real database.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction, type Tx } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import type { AuthContext } from '../../../core/auth/auth.service';
import { companyToday } from '../../../core/dates';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { glEqualsLedger } from '../../../test/gl-ledger';
import { createLot, postMovement, reverseMovements, type PostedMovement } from '../../../engines/inventory';
import { postJournal, postStockJournal, reverseStockJournal, type JournalEntry } from '../../../engines/posting';
import { listInventoryAccounts, mapInventoryAccount } from '../inventory-accounts.service';
import { stockReport } from '../stock-reports.service';

const client = new pg.Client({ connectionString: databaseUrl });
const meta = { ip: '10.0.0.1', userAgent: 'vitest' };
const ids: Record<string, string> = {};
const acct: Record<string, string> = {};
const users: Record<string, AuthContext> = {};
const today = companyToday();
let seq = 0;

const one = async (text: string, params: unknown[] = []) => (await client.query<{ id: string }>(text, params)).rows[0]!.id;
async function inTx(userId: string, work: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [userId]);
    await work();
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}
const history = (table: string, id: string, from: string | null, to: string, actor: string) =>
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ($1, $2, $3, $4, $5)`, [
    table, id, from, to, actor,
  ]);
async function user(key: string, roleCodes: string[]): Promise<void> {
  const userId = await createTestUser({ username: `ia_${key}`, roleCodes });
  const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, userId));
  users[key] = { userId, companyId: '1', sessionId: '0', username: `ia_${key}`, mustChangePassword: false, passwordExpired: false, permissions: new Set(keys) };
}
const as = <T>(who: string, work: (tx: Tx, a: AuthContext) => Promise<T>) =>
  withTransaction({ userId: users[who]!.userId, companyId: '1' }, (tx) => work(tx, users[who]!));

/** A receipt of `qty` at 10.00 into a new lot of `item`, with its journal (rule 5). */
const receive = (item: string, qty: string, date = today) =>
  as('store', async (tx, a) => {
    const lot = await createLot(tx, a, { source: 'GRN', itemId: ids[item]!, lotNo: `IA-${++seq}`, unitCost: '10.00' });
    const m = await postMovement(tx, a, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty, date, refDocType: 'TEST', refDocId: String(++seq) });
    const posting = await postStockJournal(tx, a, { movements: [m], narration: 'Receipt test' });
    return { m, entry: posting.entry! };
  });

const sign = (o: Partial<{ password: string; meaning: 'APPROVED' | 'REVIEWED'; reason: string }> = {}) => ({
  password: TEST_PASSWORD, meaning: 'APPROVED' as const, reason: 'Finance chart split per category', ...o,
});
const map = (category: string, account: string, o: Parameters<typeof sign>[0] = {}, who = 'fm') =>
  mapInventoryAccount(users[who]!, { itemCategoryId: ids[category]!, accountId: acct[account]!, signature: sign(o) }, meta);

const lineView = (e: JournalEntry) =>
  e.lines.map((l) => [Object.keys(acct).find((c) => acct[c] === l.accountId) ?? l.accountId, l.debit, l.credit]);
async function balance(code: string): Promise<string> {
  const { rows } = await client.query<{ b: string }>(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS b FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
      WHERE l.account_id = $1 AND e.status IN ('POSTED', 'REVERSED')`, [acct[code]]);
  return rows[0]!.b;
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  await user('fm', ['FINANCE_MANAGER']);
  await user('store', ['STOREKEEPER']);
  await user('wm', ['WAREHOUSE_MANAGER']);
  await user('acc', ['ACCOUNTANT']);
  const qa = await createTestUser({ username: 'ia_qa', roleCodes: ['QA_MANAGER'] });
  for (const { id, code } of (await client.query<{ id: string; code: string }>(`SELECT id, code FROM fin.accounts`)).rows) acct[code] = id;
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('IAKG', 'Kilogram') RETURNING id`);
    // Created as Masters does: no inventory account until Finance maps them.
    ids.rm = await one(`INSERT INTO master.item_categories (code, name) VALUES ('IA-RM', 'Raw material') RETURNING id`);
    ids.pm = await one(`INSERT INTO master.item_categories (code, name) VALUES ('IA-PM', 'Packing material') RETURNING id`);
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('IAWH', 'Store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'IA1', 'Rack') RETURNING id`, [wh]);
  });
  for (const [key, category] of [['rmItem', ids.rm], ['pmItem', ids.pm]] as const) {
    await inTx(users.wm!.userId, async () => {
      ids[key] = await one(
        `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required) VALUES ($1, $1, 'RM', $2, $3, 'DRAFT', false) RETURNING id`,
        [`IA-${key.toUpperCase()}`, category, ids.uom],
      );
      await history('master.items', ids[key]!, null, 'DRAFT', users.wm!.userId);
    });
    await inTx(qa, async () => {
      await history('master.items', ids[key]!, 'DRAFT', 'ACTIVE', qa);
      await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [ids[key]]);
    });
  }
});

afterAll(async () => {
  await client.end();
});

describe('inventory account per item category (0074)', () => {
  it('refuses a stock posting for a category Finance has not mapped; nothing is written', async () => {
    const before = await one(`SELECT count(*)::text AS id FROM inv.stock_movements`);
    await expect(receive('rmItem', '10')).rejects.toMatchObject({ code: 'INVENTORY_ACCOUNT_NOT_MAPPED' });
    expect(await one(`SELECT count(*)::text AS id FROM inv.stock_movements`)).toBe(before);
    const list = await listInventoryAccounts(users.fm!);
    expect(list.find((c) => c.itemCategoryId === ids.rm)).toMatchObject({ accountId: null, stockValue: '0.00', history: [] });
  });

  it('refuses a mapping with the wrong meaning, a wrong password, a non-asset, header or unknown account', async () => {
    await expect(map('rm', '1310', { meaning: 'REVIEWED' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(map('rm', '1310', { password: 'Wrong-Password-9' })).rejects.toMatchObject({ code: 'ESIGN_FAILED' });
    await expect(map('rm', '2120')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' }); // GRNI: a liability
    await expect(map('rm', '1300')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' }); // header
    await expect(mapInventoryAccount(users.fm!, { itemCategoryId: ids.rm!, accountId: '999999', signature: sign() }, meta))
      .rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await listInventoryAccounts(users.fm!)).find((c) => c.itemCategoryId === ids.rm)!.accountId).toBeNull();
  });

  it('needs fin.inventory_account.map: the Accountant is refused 403 at the route', async () => {
    const app = createApp();
    const login = await request(app).post('/api/v1/core/auth/login').send({ username: 'ia_acc', password: TEST_PASSWORD });
    const res = await request(app).post('/api/v1/fin/inventory-accounts/map').set('Authorization', `Bearer ${login.body.accessToken}`)
      .set('Idempotency-Key', 'ia-acc-1').send({ itemCategoryId: ids.rm, accountId: acct['1310'], signature: sign() });
    expect(res.status).toBe(403);
    const list = await request(app).get('/api/v1/fin/inventory-accounts').set('Authorization', `Bearer ${login.body.accessToken}`);
    expect(list.status).toBe(200);
  });

  it('maps a category (e-signed, no journal) and every stock journal then takes that account, naming the category', async () => {
    const dto = await map('rm', '1310');
    expect(dto).toMatchObject({ accountCode: '1310', history: [{ accountCode: '1310', previousAccountCode: null, effectiveDate: null, stockValue: '0.00', reclassEntryId: null }] });
    const { rows: sig } = await client.query(`SELECT meaning, reason FROM core.e_signatures WHERE record_table = 'fin.inventory_account_map' AND record_id = $1`, [dto.history[0]!.id]);
    expect(sig).toEqual([{ meaning: 'APPROVED', reason: 'Finance chart split per category' }]);
    await map('pm', '1312');
    const { entry } = await receive('rmItem', '10');
    expect(lineView(entry)).toEqual([['1310', '100.00', '0.00'], ['2120', '0.00', '100.00']]);
    const { entry: pm } = await receive('pmItem', '5');
    expect(lineView(pm)).toEqual([['1312', '50.00', '0.00'], ['2120', '0.00', '50.00']]);
    const { rows } = await client.query(`SELECT item_category_id::text AS c FROM fin.journal_lines WHERE entry_id = $1 ORDER BY line_no`, [entry.id]);
    expect(rows).toEqual([{ c: ids.rm }, { c: null }]);
    await expect(map('rm', '1310')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' }); // no change
    await glEqualsLedger();
  });

  it('a remap moves the category value by an INVENTORY_RECLASS journal; later postings use the new account', async () => {
    const before1310 = await balance('1310');
    const dto = await map('rm', '1311', { reason: 'Raw materials get their own control account' });
    const change = dto.history[0]!;
    expect(change).toMatchObject({ accountCode: '1311', previousAccountCode: '1310', effectiveDate: today, stockValue: '100.00' });
    const { rows: [entry] } = await client.query(`SELECT id, event, source_type, source_id, status, entry_date::text AS d FROM fin.journal_entries WHERE id = $1`, [change.reclassEntryId]);
    expect(entry).toMatchObject({ event: 'INVENTORY_RECLASS', source_type: 'INVENTORY_ACCOUNT_MAP', source_id: change.id, status: 'POSTED', d: today });
    expect(await balance('1311')).toBe('100.00');
    expect(await balance('1310')).toBe(String((Number(before1310) - 100).toFixed(2)));
    const { entry: later } = await receive('rmItem', '1');
    expect(lineView(later)).toEqual([['1311', '10.00', '0.00'], ['2120', '0.00', '10.00']]);
    // Nothing posted before the remap changed: the first receipt still debits 1310.
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
      WHERE l.account_id = $1 AND e.event = 'GRN_RECEIPT' AND l.debit = 100`, [acct['1310']]);
    expect(rows[0].n).toBe(1);
    await glEqualsLedger();
  });

  it('refuses a stock posting of the category dated before its remap', async () => {
    const day = new Date(`${today}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() - 1);
    await expect(receive('rmItem', '1', day.toISOString().slice(0, 10))).rejects.toMatchObject({ code: 'INVENTORY_ACCOUNT_REMAPPED' });
  });

  it('a reversal of a journal posted before the remap ends on the current account (mirror + reclass)', async () => {
    const { rows: [orig] } = await client.query<{ entry: string; movement: string; doc: string }>(
      `SELECT e.id AS entry, m.id AS movement, m.ref_doc_id AS doc FROM fin.journal_entries e
         JOIN inv.stock_movements m ON m.ref_doc_type = e.source_type AND m.ref_doc_id = e.source_id
        WHERE e.event = 'GRN_RECEIPT' AND e.source_type = 'TEST' AND m.value = 100 ORDER BY e.id LIMIT 1`);
    const before1310 = await balance('1310');
    const before1311 = await balance('1311');
    const result = await as('wm', async (tx, a) => {
      const rev: PostedMovement[] = await reverseMovements(tx, a, { movementIds: [orig!.movement], date: today, refDocType: 'TEST', refDocId: orig!.doc });
      return reverseStockJournal(tx, a, { entryId: orig!.entry, movements: rev, reason: 'Wrong receipt' });
    });
    expect(result.reclass).toBeTruthy();
    expect(lineView(result.reclass!)).toEqual([['1310', '100.00', '0.00'], ['1311', '0.00', '100.00']]);
    expect(await balance('1310')).toBe(before1310); // mirror credit 100 + reclass debit 100
    expect(await balance('1311')).toBe((Number(before1311) - 100).toFixed(2));
    await glEqualsLedger();
  });

  it('the inventory valuation reconciles per account with no difference', async () => {
    const report = await stockReport(users.fm!, 'inventory-valuation', { to: today });
    const differences = report.rows.filter((r) => r.key.startsWith('account:') && r.key.endsWith(':difference'));
    expect(differences.length).toBeGreaterThanOrEqual(3);
    for (const d of differences) expect(Number(d.cells.value)).toBe(0);
    const rm = report.rows.find((r) => r.key === `account:${acct['1311']}:stock`);
    expect(rm?.cells.value).toBe('10.00');
  });

  it('the database refuses a remap without its signature and journal, a stale replaced account, edits and deletes', async () => {
    // No e-signature / no reclass journal: refused at commit.
    await expect(inTx(users.fm!.userId, async () => {
      await client.query(`INSERT INTO fin.inventory_account_map (item_category_id, account_id, previous_account_id, effective_date, stock_value, reason)
        VALUES ($1, $2, $3, $4, 0, 'no signature')`, [ids.pm, acct['1311'], acct['1312'], today]);
    })).rejects.toThrow(/ESIGN_REQUIRED/);
    // Replaces an account that is not the category's current one.
    await expect(inTx(users.fm!.userId, async () => {
      await client.query(`INSERT INTO fin.inventory_account_map (item_category_id, account_id, previous_account_id, effective_date, reason)
        VALUES ($1, $2, $3, $4, 'stale')`, [ids.pm, acct['1311'], acct['1310'], today]);
    })).rejects.toThrow(/INVENTORY_ACCOUNT_CHANGED/);
    // A first mapping of a category already mapped.
    await expect(inTx(users.fm!.userId, async () => {
      await client.query(`INSERT INTO fin.inventory_account_map (item_category_id, account_id) VALUES ($1, $2)`, [ids.pm, acct['1311']]);
    })).rejects.toThrow(/INVENTORY_ACCOUNT_CHANGED/);
    // Append-only.
    await expect(inTx(users.fm!.userId, async () => {
      await client.query(`UPDATE fin.inventory_account_map SET reason = 'edited' WHERE item_category_id = $1`, [ids.pm]);
    })).rejects.toThrow();
    await expect(inTx(users.fm!.userId, async () => {
      await client.query(`DELETE FROM fin.inventory_account_map WHERE item_category_id = $1`, [ids.pm]);
    })).rejects.toThrow();
    // An INVENTORY_RECLASS journal is posted only by the map (never through postJournal / a rule).
    const fm = users.fm!;
    await expect(withTransaction({ userId: fm.userId, companyId: '1' }, (tx) => postJournal(tx, fm, {
      event: 'INVENTORY_RECLASS', sourceType: 'INVENTORY_ACCOUNT_MAP', sourceId: '1', date: today, narration: 'manual reclass',
      lines: [{ role: 'INVENTORY', itemCategoryId: ids.pm, debit: '1.00' }, { role: 'INVENTORY', itemCategoryId: ids.pm, credit: '1.00' }],
    }))).rejects.toThrow(/only by the inventory account map/);
  });
});
