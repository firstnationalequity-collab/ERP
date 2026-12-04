import { ImportStatus, type CreateImportRecord, type ImportMovement, type ImportRecordDto } from '@albert/shared';
import { db, withTransaction } from '../../db/client';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import { nextDocNo } from '../../core/settings/numbering.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { findPo } from './procurement.repo';
import * as repo from './import-records.repo';

const key = 'purch.po.manage' as const;
const moves = defineTransitions<ImportStatus>({
  entityTable: 'purch.import_records', statuses: ImportStatus,
  moves: [
    { from: null, to: 'PLANNED', permission: key },
    { from: 'PLANNED', to: 'IN_TRANSIT', permission: key },
    { from: 'IN_TRANSIT', to: 'ARRIVED', permission: key },
    { from: 'ARRIVED', to: 'CUSTOMS_FILED', permission: key },
    { from: 'CUSTOMS_FILED', to: 'CLEARED', permission: key },
  ],
});

function dto(record: NonNullable<Awaited<ReturnType<typeof repo.get>>>, poDocNo: string, currency: string): ImportRecordDto {
  const { id, docNo, poId, proformaNo, proformaDate, amount, status, billOfLading, vessel, etd, eta,
    arrivedOn, gdNo, filedOn, customsAgent, clearedOn } = record;
  return { id, docNo, poId, poDocNo, currency, proformaNo, proformaDate, amount, status, billOfLading, vessel, etd, eta,
    arrivedOn, gdNo, filedOn, customsAgent, clearedOn };
}
export async function listImports(auth: AuthContext, page: number, search?: string) {
  const result = await repo.list(db, auth.companyId, page, search);
  return { items: result.items.map(({ record, poDocNo, currency }) => dto(record, poDocNo, currency)), total: result.total, page, pageSize: 25 };
}
export async function getImport(auth: AuthContext, id: string) {
  const record = await repo.get(db, auth.companyId, id);
  if (!record) throw new AppError('NOT_FOUND', 'Import record not found');
  const po = await findPo(db, auth.companyId, record.poId);
  if (!po) throw new AppError('NOT_FOUND', 'Import PO not found');
  return dto(record, po.docNo, po.currency);
}
export async function createImport(auth: AuthContext, input: CreateImportRecord) {
  const id = await withTransaction(txContext(auth, 'record import proforma'), async (tx) => {
    const po = await findPo(tx, auth.companyId, input.poId, true);
    if (!po) throw new AppError('NOT_FOUND', 'Purchase order not found');
    if (po.poType !== 'IMPORT' || po.status === 'CANCELLED') throw new AppError('VALIDATION_FAILED', 'Choose a non-cancelled import purchase order');
    if (input.proformaDate > companyToday()) throw new AppError('VALIDATION_FAILED', 'Proforma date cannot be in the future');
    const id = await repo.insert(tx, { ...input, docNo: await nextDocNo(tx, 'IMPORT_RECORD'), status: 'PLANNED' });
    await recordInitialStatus(tx, moves, { entityId: id, to: 'PLANNED', actor: auth });
    return id;
  });
  return getImport(auth, id);
}
export async function moveImport(auth: AuthContext, id: string, input: ImportMovement) {
  await withTransaction(txContext(auth, input.action), async (tx) => {
    switch (input.action) {
      case 'sail':
        if (input.eta < input.etd) throw new AppError('VALIDATION_FAILED', 'ETA cannot precede ETD');
        await transition(tx, moves, { entityId: id, actor: auth, to: 'IN_TRANSIT',
          alsoSet: { bill_of_lading: input.billOfLading, vessel: input.vessel, etd: input.etd, eta: input.eta } });
        break;
      case 'arrive':
        await transition(tx, moves, { entityId: id, actor: auth, to: 'ARRIVED', alsoSet: { arrived_on: input.arrivedOn } });
        break;
      case 'file-customs':
        await transition(tx, moves, { entityId: id, actor: auth, to: 'CUSTOMS_FILED',
          alsoSet: { gd_no: input.gdNo, filed_on: input.filedOn, customs_agent: input.customsAgent } });
        break;
      case 'clear-customs':
        await transition(tx, moves, { entityId: id, actor: auth, to: 'CLEARED', alsoSet: { cleared_on: input.clearedOn } });
        break;
    }
  });
  return getImport(auth, id);
}
