import { createHash } from 'node:crypto';
import { BatchRecordStatus, type BatchRecordDto, type BatchRecordsDto, type GenerateBmrRequest } from '@albert/shared';
import { db, withTransaction } from '../../db/client';
import { userNames } from '../../core/access/access.service';
import { attachmentIdsOf, cleanFileName, download, registerAttachmentTarget, storeGeneratedFile } from '../../core/attachments/attachments.service';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { renderBatchRecord } from './bmrs.pdf';
import * as repo from './bmrs.repo';
import { findOrder, lockOrder, type ProductionOrderRow } from './production.repo';

const TABLE = 'prod.batch_records';
const GENERATE = 'prod.batch.close';
const VIEW = 'prod.view';
const moves = defineTransitions<BatchRecordStatus>({
  entityTable: TABLE,
  statuses: BatchRecordStatus,
  moves: [
    { from: null, to: 'CURRENT', permission: GENERATE },
    { from: 'CURRENT', to: 'SUPERSEDED', permission: GENERATE, reasonRequired: true },
  ],
});

registerAttachmentTarget(TABLE, { readPermission: VIEW, writePermission: GENERATE, exists: repo.batchRecordExists, gmp: true });

const qaDecided = (order: ProductionOrderRow) => order.status === 'RELEASED_FOR_SALE' || order.status === 'REJECTED';
const toDto = (row: repo.BatchRecordRow, names: Map<string, string>): BatchRecordDto => ({
  id: row.id, version: row.version, status: row.status, reason: row.reason, fileName: row.fileName, sha256: row.sha256,
  createdBy: row.createdBy, createdByName: names.get(row.createdBy) ?? row.createdBy, createdAt: row.createdAt.toISOString(),
});

export async function listBatchRecords(auth: AuthContext, orderId: string): Promise<BatchRecordsDto> {
  const order = await findOrder(db, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  const rows = await repo.batchRecordsOf(db, auth.companyId, orderId);
  const names = await userNames(db, rows.map((r) => r.createdBy));
  return {
    outputVerified: Boolean(await repo.verifiedOutput(db, auth.companyId, orderId)),
    qaDecided: qaDecided(order),
    items: rows.map((row) => toDto(row, names)),
  };
}

export async function generateBatchRecord(auth: AuthContext, orderId: string, input: GenerateBmrRequest): Promise<BatchRecordDto> {
  if (!auth.permissions.has(GENERATE)) throw new AppError('FORBIDDEN', 'You do not have permission to generate a BMR', { permission: GENERATE });
  return withTransaction(txContext(auth, input.reason), async (tx) => {
    // The order lock also serializes generation with returns, output verification, batch close and QA status changes.
    const order = await lockOrder(tx, auth.companyId, orderId);
    if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
    if (qaDecided(order)) throw new AppError('INVALID_TRANSITION', 'The BMR is locked after the QA decision', { status: order.status });
    const output = await repo.verifiedOutput(tx, auth.companyId, orderId);
    if (!output) throw new AppError('OUTPUT_NOT_VERIFIED', 'Verify batch output before generating the BMR');
    const [previous] = await repo.batchRecordsOf(tx, auth.companyId, orderId);
    const reason = input.reason ?? null;
    if (previous && !reason) throw new AppError('VALIDATION_FAILED', 'Enter a reason to regenerate the BMR');
    if (!previous && reason) throw new AppError('VALIDATION_FAILED', 'A reason is only used when regenerating the BMR');

    const version = previous ? previous.version + 1 : 1;
    const fileName = cleanFileName(`BMR-${order.batchNo}-v${version}.pdf`);
    const pdf = await renderBatchRecord(tx, order, output, version, reason);
    if (previous) await transition(tx, moves, { entityId: previous.id, to: 'SUPERSEDED', actor: auth, reason: reason! });
    const row = await repo.insertBatchRecord(tx, {
      orderId, version, fileName, status: 'CURRENT', reason, sha256: createHash('sha256').update(pdf).digest('hex'),
    });
    await recordInitialStatus(tx, moves, { entityId: row.id, to: 'CURRENT', actor: auth, reason: reason ?? undefined });
    await storeGeneratedFile(tx, {
      recordTable: TABLE, recordId: row.id, fileName, contentType: 'application/pdf', bytes: pdf,
      description: `Batch manufacturing record ${order.batchNo} v${version}`,
    });
    return toDto(row, await userNames(tx, [row.createdBy]));
  });
}

export async function batchRecordPdf(auth: AuthContext, orderId: string, docId: string): Promise<{ fileName: string; bytes: Buffer }> {
  const row = await repo.findBatchRecord(db, auth.companyId, orderId, docId);
  if (!row) throw new AppError('NOT_FOUND', 'Batch manufacturing record not found');
  const attachmentId = (await attachmentIdsOf(db, auth.companyId, TABLE, [row.id])).get(row.id);
  if (!attachmentId) throw new AppError('FILE_INTEGRITY_FAILED', 'The stored BMR PDF is missing');
  const { meta, bytes } = await download(auth, attachmentId);
  if (meta.sha256 !== row.sha256) throw new AppError('FILE_INTEGRITY_FAILED', 'The stored PDF does not match the BMR checksum');
  return { fileName: row.fileName, bytes };
}
