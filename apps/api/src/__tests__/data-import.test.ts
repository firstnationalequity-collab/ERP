import ExcelJS from 'exceljs';
import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { createApp } from '../app';
import { runSeed } from '../db/seed/run';
import { createTestUser, TEST_PASSWORD } from '../test/factories';
import { db } from '../db/client';
import { sql } from 'drizzle-orm';

const app = createApp();
const base = '/api/v1/core/data-import';
let token: string;
let adminToken: string;
const auth = () => `Bearer ${token}`;

beforeAll(async () => {
  await runSeed({ nodeEnv: 'test' });
  for (const [username, role] of [['import_warehouse', 'WAREHOUSE_MANAGER'], ['import_admin', 'SYSTEM_ADMIN']] as const) {
    await createTestUser({ username, roleCodes: [role] });
    const login = await request(app).post('/api/v1/core/auth/login').send({ username, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    if (role === 'WAREHOUSE_MANAGER') token = login.body.accessToken;
    else adminToken = login.body.accessToken;
  }
});

async function units(rows: unknown[][]) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Data');
  sheet.addRow(['code', 'name']);
  sheet.addRows(rows);
  workbook.addWorksheet('Help').addRow(['Test']);
  return { fileName: 'units.xlsx', file: Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64') };
}
const check = (body: object) => request(app).post(`${base}/UNITS/dry-run`).set('Authorization', auth()).send(body);
const run = (body: object) => request(app).post(`${base}/UNITS/import`).set('Authorization', auth()).send(body);
async function exists(code: string) {
  return (await db.execute(sql`SELECT id FROM master.uoms WHERE code=${code}`)).rows.length > 0;
}

it('downloads an Excel template with headers, an example and a help sheet', async () => {
  const response = await request(app).get(`${base}/UNITS/template`).set('Authorization', auth()).buffer(true)
    .parse((res, callback) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => callback(null, Buffer.concat(chunks)));
    });
  expect(response.status).toBe(200);
  const bytes = Buffer.from(response.body as Buffer);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  expect(workbook.getWorksheet('Data')?.getCell('A1').value).toBe('code');
  expect(workbook.getWorksheet('Data')?.getCell('A2').value).toBe('PCS');
  expect(workbook.getWorksheet('Help')?.rowCount).toBeGreaterThan(1);
});

it('reports individual invalid rows without leaving master data or a successful dry run', async () => {
  const response = await check(await units([['BOX123', 'Box'], ['BAD CODE', 'Wrong code'], ['MISSING']]));
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ checkId: null, rowCount: 3, errors: [
    { row: 3, code: 'VALIDATION_FAILED' }, { row: 4, code: 'VALIDATION_FAILED' },
  ] });
  expect(await exists('BOX123')).toBe(false);
});

it('refuses formulas and invalid workbooks before a dry run can authorize an import', async () => {
  const formula = await check(await units([['FORMULA', { formula: '1+1', result: 2 }]]));
  expect(formula.status).toBe(200);
  expect(formula.body).toMatchObject({ checkId: null, errors: [{ row: 2, code: 'VALIDATION_FAILED' }] });
  expect(await exists('FORMULA')).toBe(false);

  const invalid = await check({ fileName: 'invalid.xlsx', file: Buffer.from('Invalid workbook').toString('base64') });
  expect(invalid.status).toBe(400);
  expect(invalid.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
});

it('revalidates a successful dry run and rolls back earlier rows if a later row becomes invalid', async () => {
  const body = await units([['EARLY', 'Earlier row'], ['LATER', 'Later row']]);
  const preview = await check(body);
  expect(preview.status).toBe(200);
  expect(preview.body).toMatchObject({ errors: [], checkId: expect.any(String) });
  expect(await exists('EARLY')).toBe(false);
  const conflicting = await request(app).post('/api/v1/master/uoms').set('Authorization', auth()).send({ code: 'LATER', name: 'Already added' });
  expect(conflicting.status).toBe(201);
  const commit = await run({ ...body, checkId: preview.body.checkId });
  expect(commit.body).toMatchObject({ error: { details: { errors: [{ row: 3 }] } } });
  expect(commit.status).toBe(400);
  expect(await exists('EARLY')).toBe(false);
});

it('checks file identity, logs a successful import, and refuses an identical workbook even under a new name', async () => {
  const body = await units([['SIGNED', 'Imported unit']]);
  const preview = await check(body);
  expect(preview.status).toBe(200);
  const changed = await units([['CHANGED', 'Changed after dry run']]);
  expect((await run({ ...changed, checkId: preview.body.checkId })).status).toBe(400);
  expect(await exists('CHANGED')).toBe(false);
  expect((await run({ ...body, checkId: preview.body.checkId })).status).toBe(201);
  expect(await exists('SIGNED')).toBe(true);
  expect((await check({ ...body, fileName: 'renamed.xlsx' })).status).toBe(409);
  const log = await request(app).get(`${base}/log`).set('Authorization', auth());
  expect(log.body).toEqual(expect.arrayContaining([expect.objectContaining({
    fileName: 'units.xlsx', sha256: preview.body.sha256, rowCount: 1, createdBy: expect.any(String), createdAt: expect.any(String),
  })]));
  const admin = await request(app).post(`${base}/UNITS/dry-run`).set('Authorization', `Bearer ${adminToken}`).send(await units([['NOADMIN', 'Refused']]));
  expect(admin.status).toBe(403);
});
