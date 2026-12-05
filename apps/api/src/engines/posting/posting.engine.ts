// engines/posting — every journal goes through here (CLAUDE.md rule 5 and "Code layout"; architecture §6).
//
//  - postJournal():          a system journal for a business event: accounts from posting_rules (event, role,
//                            item category, else the default rule), created DRAFT, posted only when balanced.
//  - postStockJournal():     the journal for a set of stock movements (engines/inventory), in the SAME transaction
//                            (rule 5); customer-owned / zero-value rows post nothing (rule 12); transfers post
//                            nothing. Then sweeps any lot left empty with value (below).
//  - reverseJournal():       a correction is a mirror entry; the original becomes REVERSED (rule 4).
//  - reverseStockJournal():  the mirror of a stock journal, checked against the reversed movements, then the sweep.
//  - postInventoryReclass(): a category's stock value moved to its new inventory account (Finance remap, 0074).
//
// INVENTORY accounts (0074, owner 03-12-2026): every INVENTORY line takes the account Finance mapped to its item
// category (fin.inventory_account_map), never a posting rule; an unmapped category refuses the posting
// (INVENTORY_ACCOUNT_NOT_MAPPED). After a remap, a stock posting dated before the remap is refused
// (INVENTORY_ACCOUNT_REMAPPED), and a reversal that mirrors lines of the old account is followed by an
// INVENTORY_RECLASS journal that moves the mirrored amount onto the category's current account.
//
// Rounding sweep (owner, 18-11-2026): a lot with zero quantity has zero value. After posting movements or their
// reversal, every own-stock lot they touched that is empty but still carries value gets a value-only
// ROUNDING_SWEEP ledger row (engines/inventory) and a ROUNDING_DIFFERENCE journal against the PLACEHOLDER
// "Rounding difference" account, in the same transaction; the database refuses the commit otherwise (0016).
//
// Runs inside the caller's transaction. Journal status moves go through core/transition (rule 7) with the key of
// the business action the journal belongs to (JournalPostingKeys). System journals take the SJ series and name
// their source document and event (0013); the database re-checks balance, open period (rule 11), immutability
// and the reversal mirror (0012, 0013).
import { and, eq, inArray } from 'drizzle-orm';
import { accounts } from '../../db/schema/fin';
import { assertPeriodOpen } from '../../core/settings/periods.service';
import type { SignatureRecord } from '../../core/esign/esign.service';
import { Decimal } from 'decimal.js';
import {
  AssetCategoryRoles,
  PostingEventRoles,
  PostingStatus,
  type AccountRole,
  type PermissionKey,
  type PostingEvent,
  type StockMovementType,
  type ValueAdjustmentReason,
} from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { AppError, fromDbError } from '../../core/errors';
import { nextDocNo } from '../../core/settings/numbering.service';
import { defineTransitions, recordInitialStatus, transition, type Actor, type TransitionMap } from '../../core/transition/transition';
import { assertTaxRateConfirmed } from '../../modules/masters/catalog.service';
import { movementDocuments, sweepEmptyLot, type PostedMovement } from '../inventory';
import * as repo from './posting.repo';

export const JOURNAL_TABLE = 'fin.journal_entries';
/** System journals (0013): posted by modules, always naming their source document and event. */
export const SYSTEM_JOURNAL_SERIES = 'SJ';

/**
 * The key of the business action each event's journal belongs to: the actor posting (or reversing) the journal
 * must hold it (rule 7: every move names its key). Architecture §4: "Each module's map lists its keys when that
 * module is built" — events of later milestones (landed cost, invoices, payments, receipts, conversion) are
 * added with their module. ROUNDING_DIFFERENCE is posted with the key of the movements that left the paisa.
 * Owner — confirmed 2026-11-18 (each key checked against docs/roles.md): FG_OUTPUT is the output-verification key
 * (Q8; doer + checker Option A, owner 2026-11-18: the checker's verify posts it), FG_COST_ADJUSTMENT the batch-close key, SALES_RETURN_RECEIPT the returns-receipt key (Q9).
 */
export const JournalPostingKeys: Readonly<Partial<Record<PostingEvent, PermissionKey>>> = {
  GRN_RECEIPT: 'purch.grn.post',
  MATERIAL_ISSUE: 'inv.movement.post',
  MATERIAL_RETURN: 'inv.movement.post',
  FG_OUTPUT: 'prod.output.verify',
  FG_COST_ADJUSTMENT: 'prod.batch.approve_close',
  DISPATCH: 'fg.dispatch.post',
  SALES_RETURN_RECEIPT: 'fg.delivery.manage',
  SALES_INVOICE: 'fin.invoice.manage',
  TOLL_INVOICE: 'fin.invoice.manage',
  CREDIT_NOTE: 'fin.credit_note.approve',
  CUSTOMER_RECEIPT: 'fin.receipt.manage',
  STOCK_ADJUSTMENT: 'inv.adjustment.approve',
  LOT_DESTROYED: 'inv.lot.dispose',
  LOT_RETURNED: 'inv.lot.dispose',
  // M3 task 4 (owner Q21; Q2 2026-11-25): landed costs are entered and later bills posted by the Purchase Officer.
  LANDED_COST: 'purch.landed_cost.manage',
  IMPORT_TAX: 'purch.landed_cost.manage',
  // M3 task 5 (0031): the Accountant posts vendor invoices; the AP Officer posts approved payments.
  VENDOR_INVOICE: 'fin.invoice.manage',
  VENDOR_PAYMENT: 'fin.payment.manage',
  // M3 task 5b (0032; owner 2026-11-26): the Accountant posts approved price-claim / short-supply debit notes. A return
  // note posts LOT_RETURNED (the Warehouse Manager's witnessed disposal).
  VENDOR_DEBIT_NOTE: 'fin.debit_note.manage',
  // Owner 2026-11-27 (0035): the QC sample is taken out of stock under the QC sampling key.
  QC_SAMPLE: 'qc.result.enter',
  // M6 task 6 (owner Q13; 0059): the Production Manager's approval of the batch close posts the conversion, the
  // production variance (owner Q11) and a toll batch's cost of toll manufacturing (owner 2026-12-01).
  CONVERSION_ABSORB: 'prod.batch.approve_close',
  PRODUCTION_VARIANCE: 'prod.batch.approve_close',
  TOLL_BATCH_COST: 'prod.batch.approve_close',
  // Core enhancement 1 (owner 03-12-2026; 0074): the Finance Manager's remap of a category's inventory account.
  INVENTORY_RECLASS: 'fin.inventory_account.map',
  // Owner 2026-12-04 (PRC-05, 0090): the Accountant posts LC advices; a Finance Manager reverses them.
  LC_MARGIN_DEPOSIT: 'fin.lc.manage',
  LC_BANK_CHARGES: 'fin.lc.manage',
  LC_RETIREMENT: 'fin.lc.manage',
  LC_MARGIN_REFUND: 'fin.lc.manage',
  // Owner 2026-12-04 (FIN-06, 0091): the Accountant capitalises assets and runs depreciation; a Finance Manager disposes.
  ASSET_ACQUISITION: 'fin.asset.manage',
  DEPRECIATION: 'fin.asset.manage',
  ASSET_DISPOSAL: 'fin.asset.dispose',
  OPENING_AR: 'fin.opening.import',
  OPENING_AP: 'fin.opening.import',
  OPENING_STOCK: 'inv.opening.import',
};

/**
 * Other keys a caller may name for an event (JournalInput.key), where one business action posts another's journal.
 * Owner 2026-11-25 (Q2): posting the GRN (purch.grn.post, Storekeeper) posts the landed-cost and import-tax journals
 * of the charges entered with it, without the Storekeeper holding purch.landed_cost.manage.
 */
export const JournalAlternativeKeys: Readonly<Partial<Record<PostingEvent, readonly PermissionKey[]>>> = {
  LANDED_COST: ['purch.grn.post', 'purch.landed_cost.correct'],
  IMPORT_TAX: ['purch.grn.post', 'purch.landed_cost.correct'],
  // Owner Q5: the Finance Manager's release of an invoice in MATCH_EXCEPTION posts it.
  VENDOR_INVOICE: ['fin.invoice.match_release'],
};

/**
 * Where reversing an event's journal needs a different key than posting it: a GRN is reversed by the Warehouse
 * Manager (purch.grn.reverse, owner 2026-11-25, answer 5). Others reverse under their posting key.
 */
export const JournalReversalKeys: Readonly<Partial<Record<PostingEvent, PermissionKey>>> = {
  OPENING_AR: 'fin.invoice.reverse',
  OPENING_AP: 'fin.invoice.reverse',
  GRN_RECEIPT: 'purch.grn.reverse',
  // Owner 2026-11-26 (task 5b): a Finance Manager reverses vendor invoices and payments.
  VENDOR_INVOICE: 'fin.invoice.reverse',
  SALES_INVOICE: 'fin.invoice.reverse',
  TOLL_INVOICE: 'fin.invoice.reverse',
  CREDIT_NOTE: 'fin.credit_note.reverse',
  CUSTOMER_RECEIPT: 'fin.receipt.reverse',
  VENDOR_PAYMENT: 'fin.payment.reverse',
  // Owner 2026-11-27: a Finance Manager reverses posted debit notes.
  VENDOR_DEBIT_NOTE: 'fin.debit_note.reverse',
  LC_MARGIN_DEPOSIT: 'fin.lc.reverse',
  LC_BANK_CHARGES: 'fin.lc.reverse',
  LC_RETIREMENT: 'fin.lc.reverse',
  LC_MARGIN_REFUND: 'fin.lc.reverse',
  DEPRECIATION: 'fin.asset.reverse',
};

/**
 * Other keys a caller may name to reverse an event's journal (ReverseInput.key): reversing a GRN undoes its posted
 * landed costs in the same transaction (owner 2026-11-25, 4b), under purch.grn.reverse.
 */
export const JournalReversalAlternativeKeys: Readonly<Partial<Record<PostingEvent, readonly PermissionKey[]>>> = {
  LANDED_COST: ['purch.grn.reverse'],
  IMPORT_TAX: ['purch.grn.reverse'],
  // Owner 2026-11-27: the Finance Manager's reversal of a return debit note reverses its LOT_RETURNED journal.
  LOT_RETURNED: ['fin.debit_note.reverse'],
};

type Posting = { event: PostingEvent; counter: AccountRole };

/**
 * Stock movement type → posting event and the account role on the other side of INVENTORY (architecture §6).
 * Not here: transfers (no journal) and VALUE_ADJUSTMENT (its event follows its reason: ValueAdjustmentPosting).
 */
export const StockMovementPosting: Readonly<Partial<Record<StockMovementType, Posting>>> = {
  OPENING_RECEIPT: { event: 'OPENING_STOCK', counter: 'OPENING_BALANCE_EQUITY' },
  RECEIPT: { event: 'GRN_RECEIPT', counter: 'GRNI' },
  ISSUE: { event: 'MATERIAL_ISSUE', counter: 'WIP' },
  ISSUE_RETURN: { event: 'MATERIAL_RETURN', counter: 'WIP' },
  OUTPUT: { event: 'FG_OUTPUT', counter: 'WIP' },
  DISPATCH: { event: 'DISPATCH', counter: 'COGS' },
  SALES_RETURN: { event: 'SALES_RETURN_RECEIPT', counter: 'COGS' },
  ADJUSTMENT_IN: { event: 'STOCK_ADJUSTMENT', counter: 'INVENTORY_GAIN' },
  ADJUSTMENT_OUT: { event: 'STOCK_ADJUSTMENT', counter: 'INVENTORY_LOSS' },
  DESTROY: { event: 'LOT_DESTROYED', counter: 'REJECTION_WRITE_OFF' },
  RETURN_TO_VENDOR: { event: 'LOT_RETURNED', counter: 'ACCOUNTS_PAYABLE' },
  ROUNDING_SWEEP: { event: 'ROUNDING_DIFFERENCE', counter: 'ROUNDING_DIFFERENCE' },
  SAMPLE_ISSUE: { event: 'QC_SAMPLE', counter: 'QC_SAMPLE_EXPENSE' },
};

/** VALUE_ADJUSTMENT reason → posting event and counter role (owner Q8, 2026-11-18; LANDED_COST owner Q21, 0029). */
export const ValueAdjustmentPosting: Readonly<Record<ValueAdjustmentReason, Posting>> = {
  BATCH_CLOSE: { event: 'FG_COST_ADJUSTMENT', counter: 'WIP' },
  LANDED_COST: { event: 'LANDED_COST', counter: 'LANDED_COST_CLEARING' },
};

/** The event and counter role of one movement (undefined: no posting rule). */
export function movementPosting(m: Pick<PostedMovement, 'movementType' | 'reasonCode'>): Posting | undefined {
  if (m.movementType === 'VALUE_ADJUSTMENT') {
    return ValueAdjustmentPosting[m.reasonCode as ValueAdjustmentReason];
  }
  return StockMovementPosting[m.movementType];
}

const journalMaps = new Map<PermissionKey, TransitionMap<PostingStatus>>();
/** One complete map per key, so each move names exactly one key (as for lot creation in engines/inventory). */
function journalMap(key: PermissionKey): TransitionMap<PostingStatus> {
  let map = journalMaps.get(key);
  if (!map) {
    map = defineTransitions<PostingStatus>({
      entityTable: JOURNAL_TABLE,
      statuses: PostingStatus,
      moves: [
        { from: null, to: 'DRAFT', permission: key },
        { from: 'DRAFT', to: 'POSTED', permission: key },
        { from: 'POSTED', to: 'REVERSED', permission: key, reasonRequired: true,
          ...(key === 'fin.journal.reverse' ? { esign: ['REVERSED'] as const } : {}) },
      ],
    });
    journalMaps.set(key, map);
  }
  return map;
}

function postingKey(event: PostingEvent, requested?: PermissionKey): PermissionKey {
  const key = JournalPostingKeys[event];
  if (!key) {
    throw new AppError('VALIDATION_FAILED', `No posting key is defined for ${event} journals yet; its module adds it when it is built`, { event });
  }
  if (requested === undefined || requested === key) return key;
  if (!(JournalAlternativeKeys[event] ?? []).includes(requested)) {
    throw new AppError('VALIDATION_FAILED', `${event} journals are not posted under ${requested}`, { event, key: requested });
  }
  return requested;
}

function reversalKey(event: PostingEvent, requested?: PermissionKey): PermissionKey {
  const key = JournalReversalKeys[event] ?? postingKey(event);
  if (requested === undefined || requested === key) return key;
  if (!(JournalReversalAlternativeKeys[event] ?? []).includes(requested)) {
    throw new AppError('VALIDATION_FAILED', `${event} journals are not reversed under ${requested}`, { event, key: requested });
  }
  return requested;
}

// ---------------------------------------------------------------- types

export interface LineDimensions {
  costCenterId?: string;
  customerId?: string;
  vendorId?: string;
  productionOrderId?: string;
}

export interface JournalLineInput extends LineDimensions {
  role: AccountRole;
  /** INVENTORY: the category's mapped account (required). Other roles: the category's rule, else the default rule. */
  itemCategoryId?: string | null;
  /** FIXED_ASSET_COST / ACCUMULATED_DEPRECIATION / DEPRECIATION_EXPENSE (0091): the asset category's account (required). */
  assetCategoryId?: string | null;
  /** Exactly one of debit / credit is > 0; 2 decimals. */
  debit?: string;
  credit?: string;
  /** The tax this line books; a WITHHOLDING code must be confirmed by Finance (0013). */
  taxCodeId?: string;
  narration?: string;
}

export interface JournalInput {
  event: PostingEvent;
  /** The source document, e.g. GRN 42. */
  sourceType: string;
  sourceId: string;
  /** Entry date (YYYY-MM-DD); its period must be OPEN (rule 11). */
  date: string;
  narration: string;
  lines: JournalLineInput[];
  /** The business action's key, when it is one of JournalAlternativeKeys for the event (default: JournalPostingKeys). */
  key?: PermissionKey;
}

export interface JournalLine {
  lineNo: number;
  accountId: string;
  debit: string;
  credit: string;
  costCenterId: string | null;
  customerId: string | null;
  vendorId: string | null;
  productionOrderId: string | null;
  taxCodeId: string | null;
  narration: string | null;
}

export interface JournalEntry {
  id: string;
  docNo: string;
  entryDate: string;
  periodId: string;
  sourceType: string;
  sourceId: string | null;
  event: PostingEvent | null;
  narration: string;
  status: PostingStatus;
  postedAt: string | null;
  postedBy: string | null;
  reversalOf: string | null;
  lines: JournalLine[];
}

/** What a stock posting produced: the event's journal (null if nothing had value) and any rounding sweep. */
export interface StockPosting {
  entry: JournalEntry | null;
  rounding: { entry: JournalEntry; movements: PostedMovement[] } | null;
  /** Reversals only: the INVENTORY_RECLASS journal that moved a mirrored old-account amount to the current account. */
  reclass?: JournalEntry | null;
}

// ---------------------------------------------------------------- journals

/** Read-only, for document screens: the journals that name this source document (id, number, status). */
/** A journal of a source document; a reversal names the entry it mirrors. */
export interface SourceJournal {
  id: string;
  docNo: string;
  status: PostingStatus;
  event: PostingEvent | null;
  entryDate: string;
  reversalOf: string | null;
}

export async function journalsOfSource(
  q: Queryable,
  companyId: string,
  sourceType: string,
  sourceId: string,
): Promise<SourceJournal[]> {
  return (await repo.entriesOfSource(q, companyId, sourceType, sourceId)).map((e) => ({
    id: e.id,
    docNo: e.docNo,
    status: e.status,
    event: e.event,
    entryDate: e.entryDate,
    reversalOf: e.reversalOf,
  }));
}

export interface SubledgerLine {
  entryId: string;
  docNo: string;
  entryDate: string;
  sourceType: string;
  sourceId: string | null;
  narration: string;
  debit: string;
  credit: string;
}

/**
 * Read-only: what a production order holds on the accounts a role maps to (debit − credit), e.g. its WIP. Batch close
 * (M6 task 6; 0059) clears the batch's WIP to zero.
 */
export async function productionOrderBalance(q: Queryable, companyId: string, role: AccountRole, orderId: string): Promise<string> {
  return repo.productionOrderRoleBalance(q, companyId, role, orderId);
}

/**
 * Read-only sub-ledger: the POSTED / REVERSED journal lines one vendor has on the accounts a role maps to (every
 * posting rule of the role), oldest first; lines before `from` are summed into the opening (debit − credit).
 * The vendor ledger (M3 task 5) reads the GL's payables, never a copy.
 */
export async function vendorSubledger(
  q: Queryable,
  companyId: string,
  role: AccountRole,
  vendorId: string,
  period: { from?: string; to?: string },
): Promise<{ opening: string; lines: SubledgerLine[] }> {
  return repo.vendorSubledger(q, companyId, role, vendorId, period);
}

/** Posts a system journal for a business event. The actor must hold the event's key (JournalPostingKeys). */
export async function postJournal(tx: Tx, actor: Actor, input: JournalInput): Promise<JournalEntry> {
  if (input.event === 'ROUNDING_DIFFERENCE') {
    throw new AppError('VALIDATION_FAILED', 'Rounding differences are posted only by the stock sweep (postStockJournal)');
  }
  return post(tx, actor, postingKey(input.event, input.key), input);
}

export interface ReverseInput {
  entryId: string;
  /** Date of the reversal (YYYY-MM-DD), in an OPEN period; may be later than the original. */
  date: string;
  reason: string;
  /** As JournalInput.key: one of JournalReversalAlternativeKeys for the event. */
  key?: PermissionKey;
}

/** Mirror entry (sides swapped, same accounts, dimensions and tax codes); the original becomes REVERSED (rule 4). */
export async function reverseJournal(tx: Tx, actor: Actor, input: ReverseInput): Promise<JournalEntry> {
  return reverseEntry(tx, actor, input);
}

export function reverseManualJournal(tx: Tx, actor: Actor, input: ReverseInput, signature: SignatureRecord) {
  return reverseEntry(tx, actor, input, signature);
}

async function reverseEntry(tx: Tx, actor: Actor, input: ReverseInput, signature?: SignatureRecord): Promise<JournalEntry> {
  assertDate(input.date);
  const reason = input.reason?.trim() ?? '';
  if (reason.length < 3) throw new AppError('VALIDATION_FAILED', 'Give the reason for the reversal (at least 3 characters)');
  const original = await repo.lockEntry(tx, actor.companyId, input.entryId);
  if (!original) throw new AppError('NOT_FOUND', `Journal entry ${input.entryId} not found`);
  if (original.status !== 'POSTED') {
    throw new AppError('INVALID_TRANSITION', `Journal ${original.docNo} is ${original.status}; only a POSTED entry is reversed`, {
      status: original.status,
    });
  }
  if (original.reversalOf) throw new AppError('VALIDATION_FAILED', `Journal ${original.docNo} is itself a reversal; post a new entry instead`);
  if (original.event === 'ROUNDING_DIFFERENCE') {
    throw new AppError('VALIDATION_FAILED', `Journal ${original.docNo} sweeps paisa off an empty lot; it is never reversed`);
  }
  if ((original.event === null) !== Boolean(signature)) {
    throw new AppError('VALIDATION_FAILED', 'Use the reversal action for this journal type');
  }
  if (signature && input.date < original.entryDate) {
    throw new AppError('VALIDATION_FAILED', 'The reversal cannot predate the original journal');
  }
  const key = original.event === null ? 'fin.journal.reverse' : reversalKey(original.event, input.key);
  const map = journalMap(key);
  const lines = await repo.linesOf(tx, original.id);

  const reversal = await createDraft(tx, actor, map, {
    docNo: await nextDocNo(tx, original.event === null ? 'JV' : SYSTEM_JOURNAL_SERIES, input.date),
    entryDate: input.date,
    sourceType: original.sourceType,
    sourceId: original.sourceId,
    event: original.event,
    narration: `Reversal of ${original.docNo}: ${reason}`,
    reversalOf: original.id,
  });
  await guarded(() =>
    repo.insertLines(
      tx,
      lines.map((l, i) => ({
        entryId: reversal.id,
        lineNo: i + 1,
        accountId: l.accountId,
        debit: l.credit,
        credit: l.debit,
        costCenterId: l.costCenterId,
        customerId: l.customerId,
        vendorId: l.vendorId,
        productionOrderId: l.productionOrderId,
        taxCodeId: l.taxCodeId,
        narration: l.narration,
        itemCategoryId: l.itemCategoryId,
      })),
    ),
  );
  await guarded(() => transition(tx, map, { entityId: reversal.id, to: 'POSTED', actor }));
  await guarded(() => transition(tx, map, { entityId: original.id, to: 'REVERSED', actor, reason, signature, alsoSet: { reversal_id: reversal.id } }));
  return load(tx, reversal.id);
}

// ---------------------------------------------------------------- stock journals

export interface StockJournalInput {
  /** Rows just returned by engines/inventory for ONE document and ONE posting event, all on one date. */
  movements: readonly PostedMovement[];
  narration: string;
  /** Put on the lines opposite INVENTORY (e.g. the production order on WIP, the vendor on a debit note). */
  dimensions?: LineDimensions;
  /**
   * Lines of the same event that move no stock, balanced among themselves (never INVENTORY, so the GL keeps equal
   * to the ledger): e.g. a landed cost's consumed share, Dr PRICE_VARIANCE / Cr LANDED_COST_CLEARING (owner Q21).
   */
  otherLines?: JournalLineInput[];
  /** As JournalInput.key. */
  key?: PermissionKey;
}

/**
 * The journal for stock movements (architecture §6): INVENTORY (by item category) against the event's other
 * account, one debit and one credit per movement value; customer-owned and zero-value rows post nothing
 * (rule 12). The source document and date come from the movements. Then the rounding sweep for their lots.
 */
export async function postStockJournal(tx: Tx, actor: Actor, input: StockJournalInput): Promise<StockPosting> {
  const { movements } = input;
  if (movements.length === 0) throw new AppError('VALIDATION_FAILED', 'Name the movements to post');
  for (const m of movements) {
    if (m.reversalOf) throw new AppError('VALIDATION_FAILED', 'Reversal movements are posted with reverseStockJournal()');
    if (m.movementType === 'TRANSFER_OUT' || m.movementType === 'TRANSFER_IN') {
      throw new AppError('VALIDATION_FAILED', 'Transfers move value between locations and post no journal');
    }
    if (m.movementType === 'ROUNDING_SWEEP') throw new AppError('VALIDATION_FAILED', 'Rounding sweeps are posted by the sweep itself');
    if (!movementPosting(m)) {
      throw new AppError('VALIDATION_FAILED', `No posting rule is defined for ${m.movementType} movements (architecture §6)`, {
        movementType: m.movementType,
      });
    }
  }
  const event = oneEvent(movements);
  const { doc, date } = oneDocumentAndDate(movements);
  const key = event === 'DISPATCH' && doc.refDocType === 'DELIVERY_ORDER'
    ? 'fg.gatepass.approve'
    : postingKey(event, input.key);
  const other = input.otherLines ?? [];
  if (other.some((l) => l.role === 'INVENTORY')) {
    throw new AppError('VALIDATION_FAILED', 'Inventory lines come only from the movements');
  }
  const lines = [...stockLines(movements, input.dimensions), ...other];
  const entry = lines.length
    ? await post(tx, actor, key, { event, sourceType: doc.refDocType, sourceId: doc.refDocId, date, narration: input.narration, lines })
    : null;
  const rounding = await sweep(tx, actor, key, movements, doc, date);
  return { entry, rounding };
}

export interface ReverseStockInput {
  /** The stock journal being reversed; null when the original movements carried no value (no journal). */
  entryId: string | null;
  /** The reversal rows returned by engines/inventory reverseMovements(), all on one date. */
  movements: readonly PostedMovement[];
  reason: string;
  /** As ReverseInput.key (JournalReversalAlternativeKeys). */
  key?: PermissionKey;
}

/**
 * Reverses a stock journal together with its movements: the reversal rows must mirror movements of the journal's
 * source document and carry exactly its INVENTORY amount, so the GL keeps equal to the ledger. A journal posted with
 * otherLines (e.g. a return debit note's AP / price variance / input tax) is mirrored whole. Then the rounding sweep
 * (a mirror can leave a few paisa on a lot it empties).
 */
export async function reverseStockJournal(tx: Tx, actor: Actor, input: ReverseStockInput): Promise<StockPosting> {
  const { movements } = input;
  if (movements.length === 0) throw new AppError('VALIDATION_FAILED', 'Name the reversal movements');
  for (const m of movements) {
    if (!m.reversalOf) throw new AppError('VALIDATION_FAILED', `Movement ${m.id} is not a reversal; post it with postStockJournal()`);
  }
  const event = oneEvent(movements);
  const { doc, date } = oneDocumentAndDate(movements);
  const key = reversalKey(event, input.key);
  const valued = movements.filter(hasValue);
  const amount = valued.reduce((s, m) => s.plus(new Decimal(m.value).abs()), new Decimal(0));

  let entry: JournalEntry | null = null;
  let reclass: JournalEntry | null = null;
  if (input.entryId === null) {
    if (valued.length) {
      throw new AppError('VALIDATION_FAILED', 'These movements carry value; name the journal entry they were posted with');
    }
  } else {
    const original = await repo.findEntry(tx, actor.companyId, input.entryId);
    if (!original) throw new AppError('NOT_FOUND', `Journal entry ${input.entryId} not found`);
    const mismatch = (why: string) =>
      new AppError('VALIDATION_FAILED', `The reversed movements do not match journal ${original.docNo}: ${why}`, { entryId: original.id });
    if (original.event !== event) throw mismatch(`it posts ${original.event ?? 'a manual voucher'}, the movements are ${event}`);
    const sources = await movementDocuments(tx, actor.companyId, movements.map((m) => m.reversalOf!));
    for (const m of movements) {
      const src = sources.get(m.reversalOf!);
      if (!src || src.refDocType !== original.sourceType || src.refDocId !== original.sourceId) {
        throw mismatch(`movement ${m.reversalOf} belongs to another document`);
      }
    }
    const lines = await repo.linesOf(tx, original.id);
    const inventory = await repo.inventoryAccounts(tx, actor.companyId);
    const total = lines.filter((l) => inventory.has(l.accountId)).reduce((s, l) => s.plus(l.debit).plus(l.credit), new Decimal(0));
    if (!total.equals(amount)) throw mismatch(`the journal carries ${total.toFixed(2)}, the movements ${amount.toFixed(2)}`);
    entry = await reverseJournal(tx, actor, { entryId: original.id, date, reason: input.reason, ...(input.key ? { key: input.key } : {}) });
    reclass = await repointToCurrentAccounts(tx, actor, key, original, lines.filter((l) => inventory.has(l.accountId)), valued, date);
  }
  const rounding = await sweep(tx, actor, key, movements, doc, date);
  return { entry, rounding, reclass };
}

/**
 * Core enhancement 1 (0074): a category's stock value moves to the account Finance now maps it to, as a system journal
 * (Dr new / Cr old for the category's own-stock ledger value; a negative value the other way round), in the caller's
 * transaction, which inserted the map row `mapId` and holds the category's exclusive lock. The database checks the
 * journal against the map row at commit (fin.require_inventory_reclass).
 */
export async function postInventoryReclass(tx: Tx, actor: Actor, input: {
  mapId: string;
  itemCategoryId: string;
  fromAccountId: string;
  toAccountId: string;
  /** The category's own-stock ledger value (signed, 2 decimals). */
  value: string;
  date: string;
  narration: string;
}): Promise<JournalEntry> {
  const v = new Decimal(input.value);
  if (v.isZero()) throw new AppError('VALIDATION_FAILED', 'A category with no stock value needs no reclassification');
  const amount = v.abs().toFixed(2);
  const [debit, credit] = v.gt(0) ? [input.toAccountId, input.fromAccountId] : [input.fromAccountId, input.toAccountId];
  return post(tx, actor, postingKey('INVENTORY_RECLASS'), {
    event: 'INVENTORY_RECLASS',
    sourceType: 'INVENTORY_ACCOUNT_MAP',
    sourceId: input.mapId,
    date: input.date,
    narration: input.narration,
    lines: [
      { role: 'INVENTORY', itemCategoryId: input.itemCategoryId, debit: amount },
      { role: 'INVENTORY', itemCategoryId: input.itemCategoryId, credit: amount },
    ],
  }, [debit, credit]);
}

/**
 * After a stock reversal: a mirrored INVENTORY line on an account its category no longer maps to (Finance remapped it
 * since) is moved onto the category's current account by an INVENTORY_RECLASS journal of the same document, so each
 * inventory account keeps equal to the ledger of the categories mapped to it. Lines posted before 0074 carry no category:
 * the reversed movements' categories are used, which works when the original journal had one inventory account.
 */
async function repointToCurrentAccounts(
  tx: Tx,
  actor: Actor,
  key: PermissionKey,
  original: repo.EntryRow,
  inventoryLines: repo.LineRow[],
  movements: readonly PostedMovement[],
  date: string,
): Promise<JournalEntry | null> {
  const shifts = new Map<string, { from: string; categoryId: string; delta: Decimal }>();
  const add = (from: string, categoryId: string, delta: Decimal) => {
    const k = `${from}|${categoryId}`;
    const found = shifts.get(k);
    if (found) found.delta = found.delta.plus(delta);
    else shifts.set(k, { from, categoryId, delta });
  };
  const current = new Map<string, string>();
  const currentOf = async (categoryId: string) => {
    let accountId = current.get(categoryId);
    if (!accountId) {
      accountId = (await repo.inventoryAccountOf(tx, actor.companyId, categoryId))?.accountId;
      if (!accountId) throw notMapped(categoryId);
      current.set(categoryId, accountId);
    }
    return accountId;
  };
  // The mirror moved (credit − debit of the original line) on the original account.
  for (const l of inventoryLines) {
    if (l.itemCategoryId) add(l.accountId, l.itemCategoryId, new Decimal(l.credit).minus(l.debit));
  }
  const legacy = new Set(inventoryLines.filter((l) => !l.itemCategoryId).map((l) => l.accountId));
  if (legacy.size) {
    const byCategory = new Map<string, Decimal>();
    for (const m of movements) byCategory.set(m.itemCategoryId, (byCategory.get(m.itemCategoryId) ?? new Decimal(0)).plus(m.value));
    for (const [categoryId, delta] of byCategory) {
      if (legacy.has(await currentOf(categoryId))) continue;
      if (legacy.size !== 1) {
        throw new AppError('INVENTORY_ACCOUNT_REMAPPED', `Journal ${original.docNo} predates the inventory account map and used several inventory accounts; post a correcting document instead of reversing it`, { entryId: original.id });
      }
      add([...legacy][0]!, categoryId, delta);
    }
  }
  const lines: JournalLineInput[] = [];
  const fixed: string[] = [];
  for (const { from, categoryId, delta } of shifts.values()) {
    const to = await currentOf(categoryId);
    if (to === from || delta.isZero()) continue;
    const amount = delta.abs().toFixed(2);
    const [debit, credit] = delta.gt(0) ? [to, from] : [from, to];
    lines.push({ role: 'INVENTORY', itemCategoryId: categoryId, debit: amount }, { role: 'INVENTORY', itemCategoryId: categoryId, credit: amount });
    fixed.push(debit, credit);
  }
  if (!lines.length) return null;
  return post(tx, actor, key, {
    event: 'INVENTORY_RECLASS',
    sourceType: original.sourceType,
    sourceId: original.sourceId ?? '',
    date,
    narration: `Reversal of ${original.docNo} moved to the categories' current inventory accounts`,
    lines,
  }, fixed);
}

const notMapped = (itemCategoryId: string | null) =>
  new AppError('INVENTORY_ACCOUNT_NOT_MAPPED', 'This item category has no inventory account yet: Finance maps it under Finance → Inventory accounts', { itemCategoryId });

/** For the inventory account map (0074): hold the category's exclusive lock while its stock is valued and remapped. */
export async function lockInventoryCategory(tx: Tx, itemCategoryId: string): Promise<void> {
  await repo.lockInventoryCategory(tx, itemCategoryId);
}

const isAssetCategoryRole = (role: AccountRole): role is (typeof AssetCategoryRoles)[number] => (AssetCategoryRoles as readonly AccountRole[]).includes(role);

/** INVENTORY: the category's mapped account (0074); refuses an unmapped category or a date before its remap. */
async function inventoryAccount(tx: Tx, companyId: string, itemCategoryId: string | null, date: string): Promise<string> {
  if (!itemCategoryId) throw new AppError('VALIDATION_FAILED', 'An inventory line names its item category');
  const mapped = await repo.inventoryAccountOf(tx, companyId, itemCategoryId);
  if (!mapped) throw notMapped(itemCategoryId);
  if (mapped.effectiveDate && date < mapped.effectiveDate) {
    throw new AppError('INVENTORY_ACCOUNT_REMAPPED', `This item category's inventory account changed on ${mapped.effectiveDate.split('-').reverse().join('-')}; post on or after that day`, { itemCategoryId, effectiveDate: mapped.effectiveDate });
  }
  return mapped.accountId;
}

// ---------------------------------------------------------------- internals

const hasValue = (m: PostedMovement) => !m.customerOwned && !new Decimal(m.value).isZero();

function oneEvent(movements: readonly PostedMovement[]): PostingEvent {
  const events = [...new Set(movements.map((m) => movementPosting(m)?.event))];
  const [event] = events;
  if (events.length !== 1 || !event) {
    throw new AppError('VALIDATION_FAILED', 'One journal posts one event; post these movements separately', { events });
  }
  return event;
}

function oneDocumentAndDate(movements: readonly PostedMovement[]): { doc: { refDocType: string; refDocId: string }; date: string } {
  const [first] = movements;
  if (!first) throw new AppError('VALIDATION_FAILED', 'Name the movements to post');
  for (const m of movements) {
    if (m.refDocType !== first.refDocType || m.refDocId !== first.refDocId) {
      throw new AppError('VALIDATION_FAILED', 'One journal posts the movements of one document');
    }
    if (m.movementDate !== first.movementDate) throw new AppError('VALIDATION_FAILED', 'One journal posts movements of one date');
  }
  return { doc: { refDocType: first.refDocType, refDocId: first.refDocId }, date: first.movementDate };
}

/** INVENTORY against the counter role, per item category and side; value > 0 debits INVENTORY. */
function stockLines(movements: readonly PostedMovement[], dims: LineDimensions = {}): JournalLineInput[] {
  const lines = new Map<string, { line: JournalLineInput; amount: Decimal }>();
  const add = (role: AccountRole, itemCategoryId: string, side: 'debit' | 'credit', amount: Decimal, d: LineDimensions) => {
    const key = `${role}|${itemCategoryId}|${side}`;
    const found = lines.get(key);
    if (found) found.amount = found.amount.plus(amount);
    else lines.set(key, { line: { role, itemCategoryId, ...d }, amount });
  };
  for (const m of movements) {
    if (!hasValue(m)) continue;
    const { counter } = movementPosting(m)!;
    const v = new Decimal(m.value);
    const into = v.gt(0);
    add('INVENTORY', m.itemCategoryId, into ? 'debit' : 'credit', v.abs(), {});
    add(counter, m.itemCategoryId, into ? 'credit' : 'debit', v.abs(), dims);
  }
  return [...lines.entries()].map(([key, { line, amount }]) =>
    key.endsWith('|debit') ? { ...line, debit: amount.toFixed(2) } : { ...line, credit: amount.toFixed(2) },
  );
}

/** Rounding sweep for every own-stock lot the movements touched (owner, 18-11-2026; 0016). */
async function sweep(
  tx: Tx,
  actor: Actor,
  key: PermissionKey,
  movements: readonly PostedMovement[],
  doc: { refDocType: string; refDocId: string },
  date: string,
): Promise<StockPosting['rounding']> {
  const lotIds = [...new Set(movements.filter((m) => !m.customerOwned).map((m) => m.lotId))].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const swept: PostedMovement[] = [];
  for (const lotId of lotIds) {
    const row = await sweepEmptyLot(tx, actor, { lotId, date, ...doc });
    if (row) swept.push(row);
  }
  if (swept.length === 0) return null;
  const entry = await post(tx, actor, key, {
    event: 'ROUNDING_DIFFERENCE',
    sourceType: doc.refDocType,
    sourceId: doc.refDocId,
    date,
    narration: `Rounding difference left on empty lot ${swept.map((m) => m.lotNo).join(', ')}`,
    lines: stockLines(swept),
  });
  return { entry, movements: swept };
}

/** `fixedAccounts` (INVENTORY_RECLASS only): the account of each line, instead of the map / posting rules. */
async function post(tx: Tx, actor: Actor, key: PermissionKey, input: JournalInput, fixedAccounts?: readonly string[]): Promise<JournalEntry> {
  assertDate(input.date);
  if (!/^[A-Z][A-Z_]{1,29}$/.test(input.sourceType) || input.sourceType === 'MANUAL' || !/^[1-9]\d{0,18}$/.test(input.sourceId)) {
    throw new AppError('VALIDATION_FAILED', 'A system journal names its source document (type in capitals, not MANUAL, and id)');
  }
  const narration = input.narration?.trim() ?? '';
  if (narration.length === 0 || narration.length > 500) throw new AppError('VALIDATION_FAILED', 'Narration: 1 to 500 characters');
  if (input.lines.length < 2) throw new AppError('JOURNAL_UNBALANCED', 'A journal has at least two lines');

  const roles = PostingEventRoles[input.event];
  let debits = new Decimal(0);
  let credits = new Decimal(0);
  const amounts = input.lines.map((l, i) => {
    if (!roles.includes(l.role)) {
      throw new AppError('VALIDATION_FAILED', `Line ${i + 1}: ${input.event} does not use account role ${l.role}`, { roles });
    }
    const debit = money(l.debit ?? '0', i);
    const credit = money(l.credit ?? '0', i);
    if (debit.isZero() === credit.isZero()) {
      throw new AppError('VALIDATION_FAILED', `Line ${i + 1}: give a debit or a credit greater than zero, not both`);
    }
    debits = debits.plus(debit);
    credits = credits.plus(credit);
    return { debit: debit.toFixed(2), credit: credit.toFixed(2) };
  });
  if (!debits.equals(credits)) {
    throw new AppError('JOURNAL_UNBALANCED', `Debits ${debits.toFixed(2)} and credits ${credits.toFixed(2)} differ`, {
      debits: debits.toFixed(2),
      credits: credits.toFixed(2),
    });
  }
  for (const taxCodeId of new Set(input.lines.flatMap((l) => (l.taxCodeId ? [l.taxCodeId] : [])))) {
    await assertTaxRateConfirmed(tx, actor.companyId, taxCodeId);
  }
  if ((input.event === 'INVENTORY_RECLASS') !== Boolean(fixedAccounts)) {
    throw new AppError('VALIDATION_FAILED', 'Inventory reclassifications are posted only by the inventory account map');
  }
  const accountIds: string[] = [];
  for (const [i, l] of input.lines.entries()) {
    const fixed = fixedAccounts?.[i];
    if (fixed) {
      accountIds.push(fixed);
      continue;
    }
    if (l.role === 'INVENTORY') {
      accountIds.push(await inventoryAccount(tx, actor.companyId, l.itemCategoryId ?? null, input.date));
      continue;
    }
    if (isAssetCategoryRole(l.role)) {
      if (!l.assetCategoryId) throw new AppError('VALIDATION_FAILED', `A ${l.role} line names its asset category`);
      const accountId = await repo.assetCategoryAccount(tx, actor.companyId, l.assetCategoryId, l.role);
      if (!accountId) throw new AppError('VALIDATION_FAILED', 'Asset category not found', { assetCategoryId: l.assetCategoryId });
      accountIds.push(accountId);
      continue;
    }
    const accountId = await repo.ruleAccount(tx, actor.companyId, input.event, l.role, l.itemCategoryId ?? null);
    if (!accountId) {
      throw new AppError('POSTING_RULE_MISSING', `No active posting rule gives the ${l.role} account for ${input.event}`, {
        event: input.event,
        role: l.role,
        itemCategoryId: l.itemCategoryId ?? null,
      });
    }
    accountIds.push(accountId);
  }

  const map = journalMap(key);
  const entry = await createDraft(tx, actor, map, {
    docNo: await nextDocNo(tx, SYSTEM_JOURNAL_SERIES, input.date),
    entryDate: input.date,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    event: input.event,
    narration,
    reversalOf: null,
  });
  await guarded(() =>
    repo.insertLines(
      tx,
      input.lines.map((l, i) => ({
        entryId: entry.id,
        lineNo: i + 1,
        accountId: accountIds[i]!,
        debit: amounts[i]!.debit,
        credit: amounts[i]!.credit,
        costCenterId: l.costCenterId ?? null,
        customerId: l.customerId ?? null,
        vendorId: l.vendorId ?? null,
        productionOrderId: l.productionOrderId ?? null,
        taxCodeId: l.taxCodeId ?? null,
        narration: l.narration ?? null,
        itemCategoryId: l.role === 'INVENTORY' ? l.itemCategoryId ?? null : null,
      })),
    ),
  );
  await guarded(() => transition(tx, map, { entityId: entry.id, to: 'POSTED', actor }));
  return load(tx, entry.id);
}

const MANUAL_MANAGE = 'fin.journal.manage';

export async function createManualJournal(tx: Tx, actor: Actor, input: {
  date: string; narration: string; lines: (LineDimensions & {
    accountId: string; debit: string; credit: string; narration?: string;
  })[];
}): Promise<string> {
  if (!actor.permissions.has(MANUAL_MANAGE)) throw new AppError('FORBIDDEN', 'Manual journal permission required');
  assertDate(input.date);
  await assertPeriodOpen(tx, input.date);
  const lines = input.lines.map((line, i) => {
    const debit = money(line.debit, i);
    const credit = money(line.credit, i);
    if (debit.isZero() === credit.isZero()) {
      throw new AppError('VALIDATION_FAILED', `Line ${i + 1}: enter either a debit or a credit`);
    }
    return { ...line, debit: debit.toFixed(2), credit: credit.toFixed(2), lineNo: i + 1 };
  });
  const debits = Decimal.sum(0, ...lines.map((line) => line.debit));
  const credits = Decimal.sum(0, ...lines.map((line) => line.credit));
  if (lines.length < 2 || debits.isZero() || !debits.eq(credits)) {
    throw new AppError('JOURNAL_UNBALANCED', 'Debits and credits must be equal and positive');
  }
  const ids = [...new Set(lines.map((line) => line.accountId))];
  const chart = await tx.select().from(accounts)
    .where(and(eq(accounts.companyId, actor.companyId), inArray(accounts.id, ids))).for('share');
  if (chart.length !== ids.length || chart.some((account) => !account.isActive || !account.isPostable)) {
    throw new AppError('VALIDATION_FAILED', 'Each line needs an active postable account');
  }
  if (chart.some((account) => account.isControl)) {
    throw new AppError('CONTROL_ACCOUNT', 'Manual journals cannot post to control accounts');
  }
  const entry = await createDraft(tx, actor, journalMap(MANUAL_MANAGE), {
    docNo: await nextDocNo(tx, 'JV', input.date), entryDate: input.date, narration: input.narration,
    sourceType: 'MANUAL', sourceId: null, event: null, reversalOf: null,
  });
  await guarded(() => repo.insertLines(tx, lines.map((line) => ({ ...line, entryId: entry.id }))));
  return entry.id;
}

export async function postManualJournal(tx: Tx, actor: Actor, id: string): Promise<void> {
  const entry = await repo.lockEntry(tx, actor.companyId, id);
  if (!entry || entry.sourceType !== 'MANUAL' || entry.reversalOf) {
    throw new AppError('NOT_FOUND', 'Manual journal voucher not found');
  }
  await assertPeriodOpen(tx, entry.entryDate);
  await guarded(() => transition(tx, journalMap(MANUAL_MANAGE), { entityId: id, to: 'POSTED', actor }));
}

// Owner 03-12-2026 (0071): DRAFT → CANCELLED for a manual voucher, by its creator (fin.journal.manage) or by the
// Finance Manager (fin.journal.approve), with a reason. One map per key, so each move names exactly one key.
const cancelMaps = new Map<PermissionKey, TransitionMap<PostingStatus>>(
  (['fin.journal.manage', 'fin.journal.approve'] as const).map((key) => [key, defineTransitions<PostingStatus>({
    entityTable: JOURNAL_TABLE,
    statuses: PostingStatus,
    moves: [{ from: 'DRAFT', to: 'CANCELLED', permission: key, reasonRequired: true }],
  })]),
);

/** Cancel a DRAFT manual voucher. The caller withdraws any waiting approval first (the DB refuses otherwise). */
export async function cancelManualJournal(tx: Tx, actor: Actor, id: string, reason: string): Promise<void> {
  const entry = await repo.lockEntry(tx, actor.companyId, id);
  if (!entry || entry.sourceType !== 'MANUAL' || entry.reversalOf) {
    throw new AppError('NOT_FOUND', 'Manual journal voucher not found');
  }
  if (entry.status !== 'DRAFT') {
    throw new AppError('INVALID_TRANSITION', `Journal ${entry.docNo} is ${entry.status}; only a DRAFT voucher is cancelled`);
  }
  const key: PermissionKey | undefined = actor.permissions.has('fin.journal.approve')
    ? 'fin.journal.approve'
    : entry.createdBy === actor.userId && actor.permissions.has(MANUAL_MANAGE) ? MANUAL_MANAGE : undefined;
  if (!key) throw new AppError('FORBIDDEN', 'A journal voucher is cancelled by its creator or the Finance Manager');
  await guarded(() => transition(tx, cancelMaps.get(key)!, { entityId: id, to: 'CANCELLED', actor, reason }));
}

async function createDraft(
  tx: Tx,
  actor: Actor,
  map: TransitionMap<PostingStatus>,
  v: { docNo: string; entryDate: string; sourceType: string; sourceId: string | null; event: PostingEvent | null; narration: string; reversalOf: string | null },
): Promise<repo.EntryRow> {
  // Permission first, so nothing is written for an actor without the key.
  const move = map.moves.find((m) => m.from === null)!;
  if (move.permission !== 'SYSTEM' && !actor.permissions.has(move.permission)) {
    throw new AppError('FORBIDDEN', `Posting this journal needs ${move.permission}`, { permission: move.permission });
  }
  const entry = await guarded(() => repo.insertEntry(tx, { ...v, status: 'DRAFT' }));
  await recordInitialStatus(tx, map, { entityId: entry.id, to: 'DRAFT', actor });
  return entry;
}

async function load(tx: Tx, id: string): Promise<JournalEntry> {
  const e = await repo.reloadEntry(tx, id);
  const lines = await repo.linesOf(tx, id);
  return {
    id: e.id,
    docNo: e.docNo,
    entryDate: e.entryDate,
    periodId: e.periodId,
    sourceType: e.sourceType,
    sourceId: e.sourceId,
    event: e.event,
    narration: e.narration,
    status: e.status,
    postedAt: e.postedAt ? e.postedAt.toISOString() : null,
    postedBy: e.postedBy,
    reversalOf: e.reversalOf,
    lines: lines.map((l) => ({
      lineNo: l.lineNo,
      accountId: l.accountId,
      debit: l.debit,
      credit: l.credit,
      costCenterId: l.costCenterId,
      customerId: l.customerId,
      vendorId: l.vendorId,
      productionOrderId: l.productionOrderId,
      taxCodeId: l.taxCodeId,
      narration: l.narration,
    })),
  };
}

function money(v: string, i: number): Decimal {
  if (!/^\d{1,16}(\.\d{1,2})?$/.test(v)) {
    throw new AppError('VALIDATION_FAILED', `Line ${i + 1}: amounts are ≥ 0 with at most 2 decimals (got "${v}")`);
  }
  return new Decimal(v);
}

function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw new AppError('VALIDATION_FAILED', `Date must be YYYY-MM-DD (got "${date}")`);
  }
}

/** Turns a database guard error into the AppError it names. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw fromDbError(err) ?? err;
  }
}

/**
 * Read-only: a customer's balance on the accounts a role maps to (debit − credit, POSTED / REVERSED journals),
 * e.g. open AR = customerBalance(q, companyId, 'ACCOUNTS_RECEIVABLE', customerId) for the credit check (0049).
 */
export async function customerBalance(q: Queryable, companyId: string, role: AccountRole, customerId: string): Promise<string> {
  return repo.customerBalance(q, companyId, role, customerId);
}
