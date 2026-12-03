import type { Express } from 'express';
import request from 'supertest';
import { createTestUser, TEST_PASSWORD } from './factories';

const credentials = new WeakMap<Express, Promise<string>>();

function approverToken(app: Express) {
  let token = credentials.get(app);
  if (!token) {
    token = (async () => {
      await createTestUser({ username: 'fixture.pr.approver', roleCodes: ['PURCHASE_MANAGER'] });
      const result = await request(app).post('/api/v1/core/auth/login')
        .send({ username: 'fixture.pr.approver', password: TEST_PASSWORD });
      if (result.status !== 200) throw new Error(`PR approval fixture login failed (${result.status})`);
      return result.body.accessToken as string;
    })();
    credentials.set(app, token);
  }
  return token;
}

export async function orderAgainstRequisition<T extends {
  poDate: string;
  lines: { itemId?: string; qty: string; unitPrice: string; notes?: string | null }[];
}>(app: Express, token: string, { lines, ...header }: T) {
  const post = (url: string, bearer = token) => request(app).post(`/api/v1${url}`).set('Authorization', `Bearer ${bearer}`);
  const draft = await post('/purch/prs').send({
    prDate: header.poDate, department: 'Procurement', lines: lines.map(({ itemId, qty, notes }) => ({ itemId, qty, notes })),
  });
  if (draft.status !== 201) throw new Error(`PR fixture draft failed: ${JSON.stringify(draft.body)}`);
  const submitted = await post(`/purch/prs/${draft.body.id}/submit`);
  if (submitted.status !== 200) throw new Error(`PR fixture submission failed: ${JSON.stringify(submitted.body)}`);
  const approval = await post(`/core/approvals/${submitted.body.approvalId}/approve`, await approverToken(app))
    .send({ signature: { password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Verified requisition fixture' } });
  if (approval.status !== 200) throw new Error(`PR fixture approval failed: ${JSON.stringify(approval.body)}`);
  return post(`/purch/prs/${draft.body.id}/convert`).send({
    ...header,
    lines: lines.map((line, index) => ({ prLineId: draft.body.lines[index].id, qty: line.qty, unitPrice: line.unitPrice })),
  });
}
