import type { CreateInwardGatePass, InwardGatePassDto } from '@albert/shared';
import { db, withTransaction, type Tx } from '../../db/client';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { nextDocNo } from '../../core/settings/numbering.service';
import { companyToday, testTodayInForce } from '../../core/dates';
import { purchVendors } from '../masters/purch-refs.service';
import { findPo, findPoByDocNo } from './procurement.repo';
import * as repo from './gate-passes.repo';
import { gatePassOverdueHours } from './procurement.settings';

function assertReceiving(status: string) {
  if (!['APPROVED', 'PARTIALLY_RECEIVED'].includes(status)) {
    throw new AppError('INVALID_TRANSITION', 'Only approved or partly received purchase orders can receive a gate pass');
  }
}

export async function gatePurchaseOrder(auth: AuthContext, docNo: string) {
  const po = await findPoByDocNo(db, auth.companyId, docNo);
  if (!po) throw new AppError('NOT_FOUND', 'Purchase order not found');
  assertReceiving(po.status);
  const vendors = await purchVendors(db, auth.companyId, [po.vendorId]);
  return { id: po.id, docNo: po.docNo, vendorName: vendors.get(po.vendorId)?.name ?? '' };
}

export async function listGatePasses(auth: AuthContext, options: { id?: string; search?: string; page?: number; overdue?: boolean; openOnly?: boolean }) {
  const overdueHours = options.overdue ? await gatePassOverdueHours(db, auth.companyId) : undefined;
  const rows = await repo.gatePasses(db, auth.companyId, { ...options, overdueHours });
  const vendors = await purchVendors(db, auth.companyId, rows.map((row) => row.gate.vendorId));
  const items: InwardGatePassDto[] = rows.map(({ gate, poDocNo, grnId }) => ({
    id: gate.id, docNo: gate.docNo, poId: gate.poId, poDocNo, vendorId: gate.vendorId,
    vendorName: vendors.get(gate.vendorId)?.name ?? '', vehicle: gate.vehicle, driver: gate.driver,
    challanNo: gate.challanNo, packages: gate.packages, timeIn: gate.timeIn.toISOString(), grnId,
  }));
  return { items, total: Number(rows[0]?.total ?? 0), page: options.page ?? 1, pageSize: 25 };
}

export async function getGatePass(auth: AuthContext, id: string) {
  const [gate] = (await listGatePasses(auth, { id })).items;
  if (!gate) throw new AppError('NOT_FOUND', 'Inward gate pass not found');
  return gate;
}

export async function lockGatePassForReceipt(tx: Tx, auth: AuthContext, id: string) {
  const gate = await repo.findGatePass(tx, auth.companyId, id, true);
  if (!gate) throw new AppError('NOT_FOUND', 'Inward gate pass not found');
  const [row] = await repo.gatePasses(tx, auth.companyId, { id });
  if (row?.grnId) throw new AppError('ALREADY_EXISTS', 'This gate pass already has a GRN');
  return gate;
}

export async function createGatePass(auth: AuthContext, input: CreateInwardGatePass) {
  if (!auth.permissions.has('purch.igp.create')) throw new AppError('FORBIDDEN', 'Gate pass creation is not permitted');
  const testDay = testTodayInForce();
  const now = testDay ? new Date(`${testDay}T23:59:59+05:00`) : new Date();
  const timeIn = input.timeIn ? new Date(input.timeIn) : now;
  if (!Number.isFinite(timeIn.valueOf()) || timeIn > now) throw new AppError('VALIDATION_FAILED', 'Time in must not be in the future');
  const id = await withTransaction(txContext(auth, 'record inward gate pass'), async (tx) => {
    const po = await findPo(tx, auth.companyId, input.poId, true);
    if (!po) throw new AppError('NOT_FOUND', 'Purchase order not found');
    assertReceiving(po.status);
    const docNo = await nextDocNo(tx, 'IGP', companyToday(timeIn));
    return repo.insertGatePass(tx, { ...input, timeIn, docNo, vendorId: po.vendorId });
  });
  return getGatePass(auth, id);
}
