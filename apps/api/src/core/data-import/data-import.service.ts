import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { importCatalog, OpeningStockRow, type DataImportKind, type ImportCheckDto, type ImportRowError, type ImportRunDto, type OpeningStockAuthorization } from '@albert/shared';
import { db, withTransaction } from '../../db/client';
import { masterCell, masterImports } from '../../modules/masters/master-imports.service';
import { userNames } from '../access/access.service';
import { txContext, type AuthContext, type RequestMeta } from '../auth/auth.service';
import { AppError, fromDbError } from '../errors';
import * as repo from './data-import.repo';
import { openingDate, openingInvoiceRow, openingInvoices } from './opening-invoice-workbook';
import { importOpeningStockRow, openingStockTemplate, recordOpeningStockSignatures, verifyOpeningStock } from './opening-stock-workbook';
import { readWorkbook, templateWorkbook } from './workbook';

const importKinds = Object.keys(importCatalog) as DataImportKind[];
function isOpeningInvoice(kind: DataImportKind): kind is keyof typeof openingInvoices {
  return kind === 'OPENING_CUSTOMER_INVOICES' || kind === 'OPENING_VENDOR_INVOICES';
}
function template(kind: DataImportKind) {
  if (kind === 'OPENING_STOCK') return openingStockTemplate;
  return isOpeningInvoice(kind) ? openingInvoices[kind] : masterImports[kind];
}
function assertImport(auth: AuthContext, kind: DataImportKind) {
  if (!auth.permissions.has(importCatalog[kind].permission)) throw new AppError('FORBIDDEN', 'You cannot import this type of record');
}
function readableKinds(auth: AuthContext) {
  return importKinds.filter((kind) => auth.permissions.has('core.settings.manage') || auth.permissions.has(importCatalog[kind].permission));
}
export function importTypes(auth: AuthContext) {
  return readableKinds(auth).map((kind) => ({ kind, label: importCatalog[kind].label, canImport: auth.permissions.has(importCatalog[kind].permission),
    evidenceCompanyId: kind === 'OPENING_STOCK' && auth.permissions.has('core.settings.manage') ? auth.companyId : undefined }));
}
export async function downloadTemplate(auth: AuthContext, kind: DataImportKind) {
  if (!readableKinds(auth).includes(kind)) throw new AppError('FORBIDDEN', 'You cannot download this type of template');
  const definition = template(kind);
  return templateWorkbook(definition.columns, definition.example, definition.notes);
}

class DryRunComplete extends Error {
  constructor(readonly errors: ImportRowError[], readonly openingDate?: string) { super('Dry run complete'); }
}

function rowError(error: unknown, row: number): ImportRowError {
  if (error instanceof z.ZodError) {
    return { row, code: 'VALIDATION_FAILED', message: error.issues.map((issue) => `${issue.path.join('.') || 'Row'}: ${issue.message}`).join('. ') };
  }
  const appError = error instanceof AppError ? error : fromDbError(error);
  if (!appError || appError.status >= 500) throw error;
  return { row, code: appError.code, message: appError.message };
}

async function applyWorkbook(auth: AuthContext, kind: DataImportKind, input: { file: string; fileName: string }, commit?: {
  checkId: string; authorization?: OpeningStockAuthorization; meta: RequestMeta;
}) {
  assertImport(auth, kind);
  const spec = template(kind);
  const { rows, sha256 } = await readWorkbook(input.file, spec.columns, masterCell);
  const file = { kind, sha256, rowCount: rows.length };
  if (await repo.alreadyImported(db, auth.companyId, sha256)) throw new AppError('ALREADY_EXISTS', 'This workbook was already imported');
  const checkId = commit?.checkId;
  const stockSignatures = kind === 'OPENING_STOCK' && commit ? await verifyOpeningStock(auth, commit.authorization, commit.meta, sha256) : undefined;
  try {
    const run = await withTransaction(txContext(auth, `Excel import ${kind}: ${sha256}`), async (tx) => {
      const effective = isOpeningInvoice(kind) || kind === 'OPENING_STOCK' ? await openingDate(tx, auth.companyId) : undefined;
      if (checkId && !await repo.findCheck(tx, auth.companyId, auth.userId, checkId, { ...file, openingDate: effective })) {
        throw new AppError('VALIDATION_FAILED', 'Run a successful dry run for this file within the last hour');
      }
      const run = checkId ? await repo.insertImport(tx, { ...file, checkId, fileName: input.fileName, openingDate: effective }) : undefined;
      if (checkId && !run) throw new AppError('ALREADY_EXISTS', 'This workbook or dry run was already imported');
      if (run && stockSignatures) await recordOpeningStockSignatures(tx, run.id, stockSignatures);
      const errors: ImportRowError[] = [];
      const references = new Set<string>();
      for (const row of rows) {
        try {
          await tx.transaction(async (rowTx) => {
            const values = row.read();
            if (kind === 'OPENING_STOCK') {
              const stock = OpeningStockRow.parse(values);
              const key = JSON.stringify([stock.itemId, stock.lotNo]);
              if (references.has(key)) throw new AppError('ALREADY_EXISTS', 'This lot appears twice in the workbook');
              await importOpeningStockRow(rowTx, auth, stock, effective!, run?.id);
              references.add(key);
            } else if (isOpeningInvoice(kind)) {
              const invoice = openingInvoiceRow(values, effective!);
              const key = JSON.stringify([invoice.partyId, invoice.legacyInvoiceNo.toUpperCase()]);
              if (references.has(key)) throw new AppError('ALREADY_EXISTS', 'This invoice appears twice in the workbook');
              await openingInvoices[kind].apply(rowTx, auth, invoice, effective!, run?.id);
              references.add(key);
            } else {
              await masterImports[kind].apply(rowTx, auth, values);
            }
            await rowTx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
            await rowTx.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
          });
        } catch (error) {
          errors.push(rowError(error, row.row));
        }
      }
      if (!checkId) throw new DryRunComplete(errors, effective);
      if (errors.length) throw new AppError('VALIDATION_FAILED', 'The workbook no longer passes validation. No rows were imported.', { errors });
      return run!;
    });
    return { file, dryRun: false, run } as const;
  } catch (error) {
    if (!(error instanceof DryRunComplete)) throw error;
    const dryRunId = error.errors.length ? null : await withTransaction(txContext(auth, `Dry run ${kind}: ${sha256}`), (tx) => repo.checkImport(tx, { ...file, openingDate: error.openingDate }));
    return { file, dryRun: true, dryRunId, errors: error.errors } as const;
  }
}
export async function dryRunImport(auth: AuthContext, kind: DataImportKind, input: { file: string; fileName: string }): Promise<ImportCheckDto> {
  const result = await applyWorkbook(auth, kind, input);
  if (!result.dryRun) throw new Error('Unexpected committed import');
  return { checkId: result.dryRunId, sha256: result.file.sha256, rowCount: result.file.rowCount, errors: result.errors };
}
export async function runImport(auth: AuthContext, kind: DataImportKind, input: { file: string; fileName: string; checkId: string; authorization?: OpeningStockAuthorization }, meta: RequestMeta) {
  const result = await applyWorkbook(auth, kind, input, { ...input, meta });
  if (result.dryRun) throw new Error('Unexpected dry run');
  return { id: result.run.id, ...result.file, fileName: result.run.fileName };
}
export async function importLog(auth: AuthContext): Promise<ImportRunDto[]> {
  const rows = await repo.listImports(db, auth.companyId, readableKinds(auth));
  const names = await userNames(db, rows.map((row) => row.createdBy));
  return rows.map(({ id, kind, sha256, rowCount, fileName, createdAt, createdBy }) => ({
    id, kind: kind as DataImportKind, sha256, rowCount, fileName, createdAt: createdAt.toISOString(), createdBy,
    createdByName: names.get(createdBy) ?? createdBy,
  }));
}
