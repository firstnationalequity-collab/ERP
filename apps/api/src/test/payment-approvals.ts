// Vendor payment approval chain (core enhancement 3, owner 2026-12-03): the AP Officer creates and submits; CFO → Director → Managing
// Director approve, each a different person. Test files that pay vendors create these three users once and approve every step.
import request from 'supertest';
import type { Express } from 'express';
import pg from 'pg';
import { createTestUser, TEST_PASSWORD } from './factories';

export const PAYMENT_APPROVER_ROLES = ['CFO', 'DIRECTOR', 'MANAGING_DIRECTOR'] as const;

export interface PaymentApprovers {
  /** Bearer tokens, in step order. */
  tokens: string[];
  userIds: string[];
}

/** One user per step (`<prefix>_cfo`, `_dir`, `_md`), logged in. */
export async function createPaymentApprovers(app: Express, prefix: string): Promise<PaymentApprovers> {
  const tokens: string[] = [];
  const userIds: string[] = [];
  for (const [i, role] of PAYMENT_APPROVER_ROLES.entries()) {
    const username = `${prefix}_${['cfo', 'dir', 'md'][i]}`;
    userIds.push(await createTestUser({ username, roleCodes: [role] }));
    const res = await request(app).post('/api/v1/core/auth/login').send({ username, password: TEST_PASSWORD });
    tokens.push(res.body.accessToken as string);
  }
  return { tokens, userIds };
}

/** The latest approval of a vendor payment. */
export async function paymentApprovalId(client: pg.Client, paymentId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM core.approvals WHERE doc_table = 'purch.vendor_payments' AND doc_id = $1 ORDER BY id DESC LIMIT 1`,
    [paymentId],
  );
  if (!rows[0]) throw new Error(`no approval for payment ${paymentId}`);
  return rows[0].id;
}

/**
 * Approve every step of a payment's approval in order; stops at the first refusal and returns that response
 * (else the last step's response, status 200).
 */
export async function approvePaymentSteps(
  app: Express,
  client: pg.Client,
  approvers: PaymentApprovers,
  paymentId: string,
  extra: Record<string, unknown> = {},
): Promise<request.Response> {
  const approvalId = await paymentApprovalId(client, paymentId);
  let res: request.Response | undefined;
  for (const token of approvers.tokens) {
    res = await request(app)
      .post(`/api/v1/core/approvals/${approvalId}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .send({ signature: { password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Payment checked' }, ...extra });
    if (res.status !== 200) return res;
  }
  return res!;
}
