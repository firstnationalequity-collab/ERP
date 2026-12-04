// PRC-04 (owner 2026-12-04; 0106): budget check on purchase requisitions. Budgets per department, GL account and
// fiscal period kept by the Finance Manager; a requisition shows the remaining budget; over budget adds a Finance
// approval step. Happy paths and each refusal, through HTTP and the database guards.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { runSeed } from '../../../db/seed/run';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { mappedCategorySql } from '../../../test/inventory-accounts';
import { TEST_TODAY, testPeriodId } from '../../../test/clock';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const ids: Record<string, string> = {};

function call(who: string, method: 'get' | 'post' | 'patch', url: string, body?: object) {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body ? r.send(body) : r;
}
const sign = (meaning: 'APPROVED' | 'REJECTED', reason = 'Checked the requisition') => ({ signature: { password: TEST_PASSWORD, meaning, reason } });

async function inTx<T>(userId: string, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [userId]);
    const out = await work();
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}
const one = async (text: string, params: unknown[] = []) => (await client.query<{ id: string }>(text, params)).rows[0]!.id;
const history = (table: string, id: string, from: string | null, to: string, actor: string) =>
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ($1, $2, $3, $4, $5)`, [
    table, id, from, to, actor,
  ]);

async function steps(approvalId: string): Promise<string[]> {
  const { rows } = await client.query<{ code: string }>(
    `SELECT r.code FROM core.approval_steps s JOIN core.roles r ON r.id = s.role_id WHERE s.approval_id = $1 ORDER BY s.step_no, r.code`,
    [approvalId],
  );
  return rows.map((r) => r.code);
}

const requisition = (department: string, qty: string, estUnitCost?: string, who = 'buyer') =>
  call(who, 'post', '/purch/prs', { prDate: TEST_TODAY, department, lines: [{ itemId: ids.spare, qty, ...(estUnitCost ? { estUnitCost } : {}) }] });
const submit = (id: string, who = 'buyer') => call(who, 'post', `/purch/prs/${id}/submit`);

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['buyer', ['PURCHASE_OFFICER']],
    ['buyer2', ['PURCHASE_OFFICER']],
    ['pm', ['PURCHASE_MANAGER']],
    ['fm', ['FINANCE_MANAGER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['store', ['STOREKEEPER']],
  ] as const) {
    users[name] = await createTestUser({ username: `bud_${name}`, roleCodes: [...roles] });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `bud_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('NOS', 'Numbers') RETURNING id`);
    ids.category = await one(mappedCategorySql('SPARES', 'Spares'));
    ids.account = await one(`SELECT fin.inventory_account_of(1, $1)::text AS id`, [ids.category]);
  });
  ids.spare = await inTx(users.wm!, async () => {
    const i = await one(`INSERT INTO master.items (code, name, type, category_id, base_uom_id, status) VALUES ('SP-B', 'Bearing', 'SPARE', $1, $2, 'DRAFT') RETURNING id`,
      [ids.category, ids.uom]);
    await history('master.items', i, null, 'DRAFT', users.wm!);
    return i;
  });
  await inTx(users.pm!, async () => {
    await history('master.items', ids.spare!, 'DRAFT', 'ACTIVE', users.pm!);
    await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [ids.spare]);
  });
  ids.period = await testPeriodId(client, TEST_TODAY);
});

afterAll(async () => {
  await client.end();
});

describe('budgets (fin.budget.manage, Finance Manager)', () => {
  it('lets the Finance Manager set and change a budget; refuses others, duplicates and key changes (service and database)', async () => {
    const body = { fiscalPeriodId: ids.period, department: 'Procurement', accountId: ids.account, amount: '1000' };
    expect((await call('buyer', 'post', '/fin/budgets', body)).status).toBe(403);
    expect((await call('fm', 'post', '/fin/budgets', { ...body, amount: '-1' })).status).toBe(400);
    const created = await call('fm', 'post', '/fin/budgets', body);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ department: 'Procurement', amount: '1000.00', committed: '0.00', remaining: '1000.00' });
    ids.budget = created.body.id;
    const duplicate = await call('fm', 'post', '/fin/budgets', body);
    expect([duplicate.status, duplicate.body.error.code]).toEqual([409, 'ALREADY_EXISTS']);
    expect((await call('buyer', 'patch', `/fin/budgets/${ids.budget}`, { amount: '5' })).status).toBe(403);
    expect((await call('fm', 'patch', `/fin/budgets/${ids.budget}`, { amount: '1000.00', notes: 'Q2 spares' })).body)
      .toMatchObject({ amount: '1000.00', notes: 'Q2 spares' });
    expect((await call('fm', 'get', `/fin/budgets?fiscalPeriodId=${ids.period}`)).body).toEqual([expect.objectContaining({ id: ids.budget })]);
    expect((await call('store', 'get', '/fin/budgets')).status).toBe(403);
    await expect(inTx(users.buyer!, () => client.query(
      `INSERT INTO fin.budgets (fiscal_period_id, department, account_id, amount) VALUES ($1, 'Sales', $2, 1)`, [ids.period, ids.account],
    ))).rejects.toThrow(/FORBIDDEN: budgets are kept by Finance/);
    await expect(inTx(users.fm!, () => client.query(`UPDATE fin.budgets SET department = 'Sales' WHERE id = $1`, [ids.budget])))
      .rejects.toThrow(/RECORD_LOCKED/);
    await expect(inTx(users.fm!, () => client.query(`DELETE FROM fin.budgets WHERE id = $1`, [ids.budget]))).rejects.toThrow();
  });

  it('refuses a header (non-postable) account and a closed period (service and database)', async () => {
    const header = await one(`SELECT id::text AS id FROM fin.accounts WHERE company_id = 1 AND NOT is_postable ORDER BY id LIMIT 1`);
    const onHeader = await call('fm', 'post', '/fin/budgets', { fiscalPeriodId: ids.period, department: 'QC', accountId: header, amount: '10' });
    expect([onHeader.status, onHeader.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    await expect(inTx(users.fm!, () => client.query(
      `INSERT INTO fin.budgets (fiscal_period_id, department, account_id, amount) VALUES ($1, 'QC', $2, 10)`, [ids.period, header],
    ))).rejects.toThrow(/VALIDATION_FAILED: a budget needs an active postable account/);

    // The earliest open period, empty in this database: set a budget, then close the period.
    const periods = (await call('fm', 'get', '/core/fiscal-periods')).body as { id: string; status: string; startDate: string }[];
    const early = periods.filter((p) => p.status === 'OPEN').sort((a, b) => a.startDate.localeCompare(b.startDate))[0]!;
    expect(early.id).not.toBe(ids.period);
    const set = await call('fm', 'post', '/fin/budgets', { fiscalPeriodId: early.id, department: 'QC', accountId: ids.account, amount: '10' });
    expect(set.status).toBe(201);
    const checklist = await call('fm', 'get', `/core/fiscal-periods/${early.id}/checklist`);
    const closed = await call('fm', 'post', `/core/fiscal-periods/${early.id}/close`, {
      reason: 'Month end', acknowledged: checklist.body.blockers.length > 0, checklistVersion: checklist.body.version,
    });
    expect([closed.status, closed.body.error]).toEqual([200, undefined]);

    const create = await call('fm', 'post', '/fin/budgets', { fiscalPeriodId: early.id, department: 'QA', accountId: ids.account, amount: '10' });
    expect([create.status, create.body.error.code]).toEqual([422, 'PERIOD_CLOSED']);
    const change = await call('fm', 'patch', `/fin/budgets/${set.body.id}`, { amount: '20' });
    expect([change.status, change.body.error.code]).toEqual([422, 'PERIOD_CLOSED']);
    await expect(inTx(users.fm!, () => client.query(
      `INSERT INTO fin.budgets (fiscal_period_id, department, account_id, amount) VALUES ($1, 'QA', $2, 10)`, [early.id, ids.account],
    ))).rejects.toThrow(/PERIOD_CLOSED/);
    await expect(inTx(users.fm!, () => client.query(`UPDATE fin.budgets SET amount = 20 WHERE id = $1`, [set.body.id])))
      .rejects.toThrow(/PERIOD_CLOSED/);
    expect((await call('fm', 'get', `/fin/budgets?fiscalPeriodId=${early.id}`)).body).toEqual([expect.objectContaining({ amount: '10.00', periodStatus: 'CLOSED' })]);
  });
});

describe('requisitions against the budget', () => {
  it('shows the remaining budget and needs only the department approval within budget', async () => {
    const pr = await requisition('Procurement', '50', '10');
    expect(pr.status).toBe(201);
    expect(pr.body.lines[0]).toMatchObject({ estUnitCost: '10.000000', estValue: '500.00' });
    // The requester sees the result only; Finance (fin.view) sees the figures.
    expect(pr.body.budgetStatus).toBe('WITHIN_BUDGET');
    expect(pr.body).not.toHaveProperty('budget');
    expect((await call('fm', 'get', `/purch/prs/${pr.body.id}`)).body.budget).toEqual([expect.objectContaining({
      accountId: ids.account, budgetId: ids.budget, budget: '1000.00', committed: '0.00', requested: '500.00', remaining: '500.00', over: false,
    })]);
    // Before submission there is no approver yet: the Purchase Manager sees the result only.
    expect((await call('pm', 'get', `/purch/prs/${pr.body.id}`)).body).not.toHaveProperty('budget');
    const submitted = await submit(pr.body.id);
    expect(submitted.body).toMatchObject({ status: 'PENDING_APPROVAL', overBudget: false, budgetStatus: 'WITHIN_BUDGET' });
    expect(submitted.body).not.toHaveProperty('budget');
    expect(await steps(submitted.body.approvalId)).toEqual(['PURCHASE_MANAGER']);
    // The requisition's approver sees the figures; another department's approver and another buyer do not.
    expect((await call('pm', 'get', `/purch/prs/${pr.body.id}`)).body.budget).toEqual([expect.objectContaining({ remaining: '500.00' })]);
    for (const who of ['wm', 'buyer2']) {
      const other = await call(who, 'get', `/purch/prs/${pr.body.id}`);
      expect([other.status, other.body.budgetStatus]).toEqual([200, 'WITHIN_BUDGET']);
      expect(other.body).not.toHaveProperty('budget');
    }
    expect((await call('pm', 'post', `/core/approvals/${submitted.body.approvalId}/approve`, sign('APPROVED'))).status).toBe(200);
    expect((await call('buyer', 'get', `/purch/prs/${pr.body.id}`)).body.status).toBe('SUBMITTED');
    expect((await call('fm', 'get', `/fin/budgets?fiscalPeriodId=${ids.period}`)).body[0]).toMatchObject({ committed: '500.00', remaining: '500.00' });
  });

  it('adds the Finance Manager step when over budget; both must approve; a rejected requisition frees its share', async () => {
    const pr = await requisition('Procurement', '60', '10');
    expect(pr.body).toMatchObject({ budgetStatus: 'OVER_BUDGET', overBudget: null });
    expect(pr.body).not.toHaveProperty('budget');
    expect((await call('fm', 'get', `/purch/prs/${pr.body.id}`)).body.budget[0])
      .toMatchObject({ committed: '500.00', requested: '600.00', remaining: '-100.00', over: true });
    const submitted = await submit(pr.body.id);
    expect(submitted.body).toMatchObject({ status: 'PENDING_APPROVAL', overBudget: true });
    expect(await steps(submitted.body.approvalId)).toEqual(['PURCHASE_MANAGER', 'FINANCE_MANAGER']);
    const approval = `/core/approvals/${submitted.body.approvalId}`;
    expect((await call('buyer', 'post', `${approval}/approve`, sign('APPROVED'))).status).toBe(403);
    expect((await call('pm', 'post', `${approval}/approve`, sign('APPROVED'))).status).toBe(200);
    expect((await call('buyer', 'get', `/purch/prs/${pr.body.id}`)).body.status).toBe('PENDING_APPROVAL');
    expect((await call('fm', 'post', `${approval}/approve`, sign('APPROVED', 'Over budget accepted for the shutdown'))).status).toBe(200);
    expect((await call('buyer', 'get', `/purch/prs/${pr.body.id}`)).body.status).toBe('SUBMITTED');

    const third = await requisition('Procurement', '1', '600');
    const pending = await submit(third.body.id);
    expect(pending.body.overBudget).toBe(true);
    expect((await call('fm', 'get', `/fin/budgets?fiscalPeriodId=${ids.period}`)).body[0]).toMatchObject({ committed: '1700.00', remaining: '-700.00' });
    expect((await call('pm', 'post', `/core/approvals/${pending.body.approvalId}/reject`, sign('REJECTED', 'Not this month'))).status).toBe(200);
    expect((await call('buyer', 'get', `/purch/prs/${third.body.id}`)).body.status).toBe('DRAFT');
    expect((await call('fm', 'get', `/fin/budgets?fiscalPeriodId=${ids.period}`)).body[0]).toMatchObject({ committed: '1100.00', remaining: '-100.00' });
  });

  it('needs an estimated cost on a budgeted account; an unbudgeted department is not checked', async () => {
    const unpriced = await requisition('Procurement', '1');
    expect(unpriced.status).toBe(201);
    expect(unpriced.body.lines[0].estUnitCost).toBeNull();
    expect(unpriced.body.budgetStatus).toBe('MISSING_COST');
    expect((await call('fm', 'get', `/purch/prs/${unpriced.body.id}`)).body.budget[0]).toMatchObject({ unpriced: 1 });
    const refused = await submit(unpriced.body.id);
    expect([refused.status, refused.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(refused.body.error.message).toMatch(/estimated unit cost/);
    const production = await requisition('Production', '1000');
    expect(production.body.budgetStatus).toBe('NOT_BUDGETED');
    expect((await call('fm', 'get', `/purch/prs/${production.body.id}`)).body.budget)
      .toEqual([expect.objectContaining({ budgetId: null, remaining: null, over: false })]);
    const free = await submit(production.body.id);
    expect(free.body).toMatchObject({ status: 'PENDING_APPROVAL', overBudget: false });
    expect(await steps(free.body.approvalId)).toEqual(['PRODUCTION_MANAGER']);
  });

  it('database: the submission must carry its budget result and the Finance step when over budget', async () => {
    const pr = (await requisition('Procurement', '200', '10')).body;
    const pendingWithDepartmentStepOnly = (overBudget: boolean) => inTx(users.buyer!, async () => {
      const approval = await one(`INSERT INTO core.approvals (doc_type, doc_table, doc_id, doc_no, measure, requested_by, status)
        VALUES ('PURCHASE_REQUISITION', 'purch.purchase_requisitions', $1, $2, 'NONE', $3, 'PENDING') RETURNING id`, [pr.id, pr.docNo, users.buyer]);
      await history('core.approvals', approval, null, 'PENDING', users.buyer!);
      const step = await one(`INSERT INTO core.approval_steps (approval_id, step_no, role_id, rule_id, status)
        SELECT $1, 1, r.role_id, r.id, 'PENDING' FROM core.approval_rules r
         WHERE r.doc_type = 'PURCHASE_REQUISITION_PROCUREMENT' AND r.is_active ORDER BY r.id LIMIT 1 RETURNING id`, [approval]);
      await history('core.approval_steps', step, null, 'PENDING', users.buyer!);
      await history('purch.purchase_requisitions', pr.id, 'DRAFT', 'PENDING_APPROVAL', users.buyer!);
      await client.query(`UPDATE purch.purchase_requisitions SET status = 'PENDING_APPROVAL', over_budget = $2 WHERE id = $1`, [pr.id, overBudget]);
    });
    await expect(pendingWithDepartmentStepOnly(false)).rejects.toThrow(/must be submitted with its budget result \(over budget: true\)/);
    await expect(pendingWithDepartmentStepOnly(true)).rejects.toThrow(/needs the Finance approval step/);
    // The budget account is the item category's account, whatever the client sends.
    await expect(inTx(users.buyer!, () => client.query(`UPDATE purch.pr_lines SET budget_account_id = NULL WHERE pr_id = $1`, [pr.id]))).resolves.toBeDefined();
    expect((await client.query<{ a: string }>(`SELECT budget_account_id::text AS a FROM purch.pr_lines WHERE pr_id = $1`, [pr.id])).rows[0]!.a).toBe(ids.account);
  });

  it('locks the budget: two requisitions submitted together cannot both use its last part', async () => {
    const budget = await call('fm', 'post', '/fin/budgets', { fiscalPeriodId: ids.period, department: 'Warehouse', accountId: ids.account, amount: '1000' });
    expect(budget.status).toBe(201);
    const [a, b] = await Promise.all([requisition('Warehouse', '60', '10'), requisition('Warehouse', '60', '10', 'buyer2')]);
    const results = await Promise.all([submit(a.body.id), submit(b.body.id, 'buyer2')]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(results.map((r) => r.body.overBudget).sort()).toEqual([false, true]);
  });
});
