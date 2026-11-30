// Lot date correction (M5 task 1; owner confirmed 2026-11-30; CLAUDE.md rule 1; 0043).
//
// A wrong mfg / expiry / retest date entered at receipt is a data-entry error, not an extension. The QC Manager
// (qc.lot.correct_dates) corrects it only while the lot is QUARANTINE or UNDER_TEST, with their own e-signature
// APPROVED on the lot (subject names the new dates), a reason, and the supplier's CoA attached (not voided) to the
// lot's current OPEN / SAMPLED sample request. Each correction is an insert-only row (old → new of every date) and the
// lot is updated in the same transaction. Refused once the lot is APPROVED / RELEASED or later (RETEST_DUE, EXPIRED,
// HOLD, REJECTED, ...): EXPIRY_LOCKED. Material lots only: an FG lot's dates come from its batch record
// (FG_LOT_QA_DECIDES). The database (0043) re-checks every rule.
import type { CorrectLotDatesRequest, LotDateCorrectionDto, LotDatesDto } from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { attachmentRef, list as listAttachments } from '../../core/attachments/attachments.service';
import { userNames } from '../../core/access/access.service';
import { getLot, LOT_TABLE, lockLotForDecision, recordLotDateCorrection, type Lot } from '../../engines/inventory';
import { qcItems, type QcItemRef } from '../masters/qc-refs.service';
import { SAMPLE_REQUEST_TABLE } from './sample-requests.service';
import * as samplesRepo from './sample-requests.repo';
import * as repo from './lot-dates.repo';

export const CORRECT_DATES_KEY = 'qc.lot.correct_dates' as const;
const CORRECTABLE = ['QUARANTINE', 'UNDER_TEST'] as const;
type Correctable = (typeof CORRECTABLE)[number];

interface LotDates {
  mfgDate: string | null;
  expiryDate: string | null;
  retestDate: string | null;
}

/** The e-signature subject: binds the signature to the lot and its new dates (SQL: qc.date_correction_subject). */
export function dateCorrectionSubject(lotId: string, d: LotDates): string {
  return `CORRECT DATES lot ${lotId} mfg ${d.mfgDate ?? 'none'} expiry ${d.expiryDate ?? 'none'} retest ${d.retestDate ?? 'none'}`;
}

interface State {
  lot: Lot;
  item: QcItemRef | undefined;
  /** The lot's current OPEN / SAMPLED sample request. */
  requestId: string | null;
}

async function stateOf(q: Queryable, companyId: string, lot: Lot, lock: boolean): Promise<State> {
  const items = await qcItems(q, companyId, [lot.itemId]);
  const requests = await samplesRepo.byLots(q, companyId, [lot.id], lock);
  const current = requests.filter((r) => r.status === 'OPEN' || r.status === 'SAMPLED').at(-1);
  return { lot, item: items.get(lot.itemId), requestId: current?.id ?? null };
}

/** Why the lot's dates cannot be corrected now (empty = they can). */
function blockersOf(s: State, auth: AuthContext): { code: 'FORBIDDEN' | 'FG_LOT_QA_DECIDES' | 'EXPIRY_LOCKED' | 'COA_REQUIRED'; message: string }[] {
  const out: { code: 'FORBIDDEN' | 'FG_LOT_QA_DECIDES' | 'EXPIRY_LOCKED' | 'COA_REQUIRED'; message: string }[] = [];
  if (!auth.permissions.has(CORRECT_DATES_KEY)) out.push({ code: 'FORBIDDEN', message: 'Only the QC Manager corrects lot dates' });
  if (s.item?.type === 'FG') {
    out.push({ code: 'FG_LOT_QA_DECIDES', message: `Finished-goods lot ${s.lot.lotNo} takes its dates from the batch record; QC does not correct them` });
  }
  if (!(CORRECTABLE as readonly string[]).includes(s.lot.status)) {
    out.push({
      code: 'EXPIRY_LOCKED',
      message: `Lot ${s.lot.lotNo} is ${s.lot.status}: its dates are corrected only before QC approval (QUARANTINE / UNDER_TEST); an expiry date is never changed or extended after that`,
    });
  } else if (s.requestId === null) {
    out.push({ code: 'COA_REQUIRED', message: `Lot ${s.lot.lotNo} has no open sample request to attach the supplier's CoA to` });
  }
  return out;
}

async function correctionDtos(q: Queryable, companyId: string, lotId: string): Promise<LotDateCorrectionDto[]> {
  const rows = await repo.correctionsOfLot(q, companyId, lotId);
  const names = await userNames(q, [...new Set(rows.map((r) => r.correctedBy))]);
  return rows.map((r) => ({
    id: r.id,
    lotStatus: r.lotStatus,
    oldMfgDate: r.oldMfgDate,
    newMfgDate: r.newMfgDate,
    oldExpiryDate: r.oldExpiryDate,
    newExpiryDate: r.newExpiryDate,
    oldRetestDate: r.oldRetestDate,
    newRetestDate: r.newRetestDate,
    reason: r.reason,
    coaAttachmentId: r.coaAttachmentId,
    correctedBy: r.correctedBy,
    correctedByName: names.get(r.correctedBy) ?? r.correctedBy,
    correctedAt: r.correctedAt.toISOString(),
  }));
}

export async function getLotDates(auth: AuthContext, lotId: string): Promise<LotDatesDto> {
  const lot = await getLot(db, auth.companyId, lotId);
  const s = await stateOf(db, auth.companyId, lot, false);
  const blockers = blockersOf(s, auth);
  const files = s.requestId ? (await listAttachments(auth, SAMPLE_REQUEST_TABLE, s.requestId)).filter((f) => f.voided === null) : [];
  if (s.requestId && files.length === 0 && blockers.length === 0) {
    blockers.push({ code: 'COA_REQUIRED', message: "Attach the supplier's CoA to the lot's sample request first" });
  }
  return {
    lotId: lot.id,
    lotNo: lot.lotNo,
    lotStatus: lot.status,
    itemCode: s.item?.code ?? '',
    itemName: s.item?.name ?? '',
    itemType: s.item?.type ?? '',
    mfgDate: lot.mfgDate,
    expiryDate: lot.expiryDate,
    retestDate: lot.retestDate,
    sampleRequestId: s.requestId,
    coaFiles: files,
    canCorrect: blockers.length === 0,
    blockers: blockers.map((b) => b.message),
    corrections: await correctionDtos(db, auth.companyId, lot.id),
  };
}

/** Every rule the service checks before and (under lock) inside the transaction. */
async function assertCorrection(tx: Tx, auth: AuthContext, lotId: string, input: CorrectLotDatesRequest): Promise<State & { lot: Lot & { status: Correctable } }> {
  const lot = await lockLotForDecision(tx, auth.companyId, lotId);
  const s = await stateOf(tx, auth.companyId, lot, true);
  const [first] = blockersOf(s, auth);
  if (first) throw new AppError(first.code, first.message);

  const next: LotDates = { mfgDate: input.mfgDate, expiryDate: input.expiryDate, retestDate: input.retestDate };
  if (next.mfgDate === lot.mfgDate && next.expiryDate === lot.expiryDate && next.retestDate === lot.retestDate) {
    throw new AppError('VALIDATION_FAILED', 'The correction changes none of the lot\'s dates');
  }
  if (next.mfgDate !== null && next.mfgDate > companyToday()) {
    throw new AppError('VALIDATION_FAILED', 'A manufacturing date is not in the future', { field: 'mfgDate' });
  }
  if (s.item?.type === 'API' && (next.mfgDate === null || next.expiryDate === null || next.retestDate === null)) {
    throw new AppError('VALIDATION_FAILED', 'An API lot keeps its manufacturing, expiry and retest dates');
  }
  const coa = await attachmentRef(tx, auth.companyId, input.coaAttachmentId);
  if (!coa || coa.recordTable !== SAMPLE_REQUEST_TABLE || coa.recordId !== s.requestId || coa.voided) {
    throw new AppError('COA_REQUIRED', "Cite the supplier's CoA attached (not voided) to the lot's current sample request");
  }
  return s as State & { lot: Lot & { status: Correctable } };
}

export async function correctLotDates(auth: AuthContext, lotId: string, input: CorrectLotDatesRequest, meta: RequestMeta): Promise<LotDatesDto> {
  if (input.signature.meaning !== 'APPROVED') throw new AppError('VALIDATION_FAILED', 'A date correction is signed with the meaning APPROVED');
  // Refuse before asking for the password, then again under lock.
  await withTransaction(txContext(auth), (tx) => assertCorrection(tx, auth, lotId, input));
  const next: LotDates = { mfgDate: input.mfgDate, expiryDate: input.expiryDate, retestDate: input.retestDate };
  const proof = await verifySignature(auth, input.signature, meta, dateCorrectionSubject(lotId, next));
  await withTransaction(txContext(auth, `QC date correction of lot ${lotId}: ${input.signature.reason}`), async (tx) => {
    const s = await assertCorrection(tx, auth, lotId, input);
    const sig = await recordSignature(tx, proof, { table: LOT_TABLE, id: s.lot.id }, ['APPROVED']);
    await repo.insertCorrection(tx, {
      lotId: s.lot.id,
      lotStatus: s.lot.status,
      sampleRequestId: s.requestId!,
      oldMfgDate: s.lot.mfgDate,
      newMfgDate: next.mfgDate,
      oldExpiryDate: s.lot.expiryDate,
      newExpiryDate: next.expiryDate,
      oldRetestDate: s.lot.retestDate,
      newRetestDate: next.retestDate,
      reason: sig.reason,
      coaAttachmentId: input.coaAttachmentId,
      esignId: sig.id,
    });
    await recordLotDateCorrection(tx, s.lot.id, next);
  });
  return getLotDates(auth, lotId);
}
