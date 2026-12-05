import { OpeningLotStatuses, OpeningStockRow, type OpeningStockAuthorization, type WitnessSignRequest } from '@albert/shared';
import { Decimal } from 'decimal.js';
import type { Tx } from '../../db/client';
import { createOpeningLot, postMovement, validateOpeningLot } from '../../engines/inventory';
import { postStockJournal } from '../../engines/posting';
import { assertStockLocation } from '../../modules/masters/stock-refs.service';
import { readStoredFile } from '../attachments/attachments.service';
import { permissionKeysForUser } from '../auth/auth.repo';
import type { AuthContext, RequestMeta } from '../auth/auth.service';
import { AppError } from '../errors';
import { recordSignature, verifyWitness, type SignatureProof } from '../esign/esign.service';

export const openingStockTemplate = {
  columns: ['itemId', 'locationId', 'lotNo', 'status', 'qty', 'unitCost', 'mfrBatchNo', 'manufacturer', 'mfgDate', 'expiryDate', 'retestDate', 'assayPct', 'waterPct', 'evidenceId', 'ownerCustomerId'],
  example: { itemId: '1', locationId: '1', lotNo: 'LEGACY-LOT-1', status: 'QUARANTINE', qty: '25.0000', unitCost: '10.250000' },
  notes: [
    `Allowed statuses: ${OpeningLotStatuses.join(', ')}. Quantities use the item's base unit. Use zero cost for customer-owned toll stock.`,
    'APPROVED needs QC evidence and sign-off. HOLD and RELEASED need QA evidence and sign-off. Include the legacy batch number and prior closure evidence for RELEASED.',
    'Enter the attachment ID of the company PDF containing the legacy disposition evidence. Finance signs the workbook before import.',
  ],
};

type AuthorizationProofs = { finance: SignatureProof; qc?: SignatureProof; qa?: SignatureProof };

export async function verifyOpeningStock(auth: AuthContext, input: OpeningStockAuthorization | undefined, meta: RequestMeta, sha256: string): Promise<AuthorizationProofs> {
  if (!input) throw new AppError('WITNESS_REQUIRED', 'A Finance Manager must authorize the workbook');
  const sign = (signature: WitnessSignRequest) => {
    if (signature.meaning !== 'APPROVED') throw new AppError('ESIGN_FAILED', 'Opening stock must be signed as APPROVED');
    return verifyWitness(auth, signature, meta, `opening-stock:${sha256}`);
  };
  const finance = await sign(input.finance);
  const qc = input.qc ? await sign(input.qc) : undefined;
  const qa = input.qa ? await sign(input.qa) : undefined;
  if (finance.userId === qc?.userId || finance.userId === qa?.userId) {
    throw new AppError('SEGREGATION_OF_DUTIES', 'The Finance and quality signatures must be independent');
  }
  return { finance, qc, qa };
}

export async function recordOpeningStockSignatures(tx: Tx, runId: string, { finance, qc, qa }: AuthorizationProofs) {
  const check = async (proof: SignatureProof, keys: readonly ('fin.opening.import' | 'qc.lot.change_status' | 'qa.batch.release' | 'qa.lot.hold')[]) => {
    const userKeys = await permissionKeysForUser(tx, proof.userId);
    if (!keys.some((key) => userKeys.includes(key))) throw new AppError('FORBIDDEN', 'The signer is missing the opening stock authorization permission');
    await recordSignature(tx, proof, { table: 'core.data_import_runs', id: runId }, ['APPROVED']);
  };
  await check(finance, ['fin.opening.import']);
  if (qc) await check(qc, ['qc.lot.change_status']);
  if (qa) await check(qa, ['qa.batch.release', 'qa.lot.hold']);
}

export async function importOpeningStockRow(tx: Tx, auth: AuthContext, row: OpeningStockRow, date: string, runId?: string) {
  if (!new Decimal(row.qty).gt(0)) throw new AppError('VALIDATION_FAILED', 'Quantity must be greater than zero');
  if (row.assayPct !== undefined && !new Decimal(row.assayPct).gt(0)) throw new AppError('VALIDATION_FAILED', 'Assay must be greater than zero');
  await assertStockLocation(tx, auth.companyId, row.locationId, true);
  if (row.evidenceId) {
    const file = await readStoredFile(tx, auth.companyId, row.evidenceId);
    if (file.recordTable !== 'core.companies' || file.recordId !== auth.companyId || file.contentType !== 'application/pdf' || file.voided) {
      throw new AppError('VALIDATION_FAILED', 'Select a current legacy evidence PDF attached to this company');
    }
  }
  if (!runId) return validateOpeningLot(tx, auth, row, date);
  const lot = await createOpeningLot(tx, auth, row, runId, date);
  const movement = await postMovement(tx, auth, { type: 'OPENING_RECEIPT', refDocType: 'OPENING_STOCK', refDocId: lot.id,
    lotId: lot.id, locationId: row.locationId, qty: row.qty, date });
  await postStockJournal(tx, auth, { movements: [movement], narration: `Opening stock ${lot.lotNo}` });
}
