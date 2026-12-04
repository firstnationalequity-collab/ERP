// "Extra issuances" report (core enhancement 2; 0075): every material issued to a batch beyond its lot plan, with the
// reason, the Production Manager who authorised it, the dispensing checker and (for fin.costing.view) the value issued
// to WIP. Also feeds the batch cost report's "of which extra issues" column and the BMR section.
import { Decimal } from 'decimal.js';
import type { ExtraIssueReportQuery, ExtraIssueReportRow } from '@albert/shared';
import { db, type Queryable } from '../../db/client';
import { AppError } from '../../core/errors';
import type { AuthContext } from '../../core/auth/auth.service';
import { signatureManifestations } from '../../core/esign/esign.service';
import { userNames } from '../../core/access/access.service';
import { lotsByIds, movementsOfDocument } from '../../engines/inventory';
import { productionItemNames } from '../masters/production-refs.service';
import { PROD_ORDER_DOC } from './orders.service';
import * as repo from './extra-issues.repo';
import { deviationDocNos } from '../qa/deviations.service';

/** Movement date and WIP value (positive) of each extra issue, read through the inventory engine. */
async function movementFacts(q: Queryable, companyId: string, rows: repo.ExtraIssueRow[]) {
  const facts = new Map<string, { date: string; value: string }>();
  for (const orderId of new Set(rows.map((r) => r.orderId))) {
    for (const m of await movementsOfDocument(q, companyId, { refDocType: PROD_ORDER_DOC, refDocId: orderId })) {
      facts.set(m.id, { date: m.movementDate, value: new Decimal(m.value).neg().toFixed(2) });
    }
  }
  return facts;
}

export async function extraIssueReport(auth: AuthContext, query: ExtraIssueReportQuery): Promise<ExtraIssueReportRow[]> {
  if (query.from && query.to && query.from > query.to) throw new AppError('VALIDATION_FAILED', 'From must be on or before To', { field: 'from' });
  return extraIssueRows(db, auth, query);
}

export async function extraIssueRows(q: Queryable, auth: AuthContext, query: ExtraIssueReportQuery): Promise<ExtraIssueReportRow[]> {
  const rows = await repo.extraIssues(q, auth.companyId, query);
  if (rows.length === 0) return [];
  const facts = await movementFacts(q, auth.companyId, rows);
  const inRange = rows.filter((r) => {
    const d = facts.get(r.movementId)?.date;
    return d !== undefined && (!query.from || d >= query.from) && (!query.to || d <= query.to);
  });
  const items = await productionItemNames(q, auth.companyId, [...new Set(inRange.flatMap((r) => [r.itemId, r.productItemId]))]);
  const lots = await lotsByIds(q, auth.companyId, inRange.map((r) => r.lotId));
  const users = await userNames(q, inRange.flatMap((r) => [r.createdBy, ...(r.verifiedBy ? [r.verifiedBy] : [])]));
  const authorised = await signatureManifestations(q, auth.companyId, inRange.map((r) => r.authorizationEsignId));
  const deviations = await deviationDocNos(q, auth.companyId, inRange.flatMap((r) => (r.deviationId ? [r.deviationId] : [])));
  const seesCost = auth.permissions.has('fin.costing.view');
  return inRange.map((r) => {
    const item = items.get(r.itemId);
    const fact = facts.get(r.movementId)!;
    return {
      issueId: r.issueId,
      orderId: r.orderId,
      batchNo: r.batchNo,
      productName: items.get(r.productItemId)?.name ?? '',
      materialLineNo: r.materialLineNo,
      itemCode: item?.code ?? '',
      itemName: item?.name ?? '',
      lotNo: lots.get(r.lotId)?.lotNo ?? '',
      qty: r.qty,
      uomCode: item?.uomCode ?? '',
      value: seesCost ? fact.value : null,
      reason: r.reason,
      issuedOn: fact.date,
      issuedAt: r.createdAt.toISOString(),
      issuedByName: users.get(r.createdBy) ?? null,
      authorizedByName: authorised.get(r.authorizationEsignId)?.name ?? null,
      verifiedByName: r.verifiedBy ? (users.get(r.verifiedBy) ?? null) : null,
      deviationDocNo: r.deviationId ? (deviations.get(r.deviationId) ?? null) : null,
      status: r.status,
    };
  });
}

/** Value issued to each batch by extra issues, movements dated up to `to` (batch cost report). */
export async function extraIssuedValues(q: Queryable, companyId: string, orderIds: string[], to: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (orderIds.length === 0) return out;
  const rows = await repo.extraIssues(q, companyId, { orderIds });
  const facts = await movementFacts(q, companyId, rows);
  for (const r of rows) {
    const f = facts.get(r.movementId);
    if (f && f.date <= to) out.set(r.orderId, new Decimal(out.get(r.orderId) ?? 0).plus(f.value).toFixed(2));
  }
  return out;
}
