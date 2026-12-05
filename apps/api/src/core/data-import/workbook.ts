import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';
import { MAX_IMPORT_BYTES } from '@albert/shared';
import { AppError } from '../errors';

const ROW_LIMIT = 500;
const EXPANDED_LIMIT = 10 * 1024 * 1024;

/** Check compressed members before passing untrusted ZIP content to the workbook reader. */
function verifyArchive(bytes: Buffer): void {
  const endSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const end = bytes.lastIndexOf(endSignature);
  if (end < 0 || end + 22 > bytes.length || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) throw new Error('Invalid archive');
  const entries = bytes.readUInt16LE(end + 10);
  const directory = bytes.readUInt32LE(end + 16);
  if (entries === 0 || entries > 100 || directory >= end || directory + bytes.readUInt32LE(end + 12) !== end) throw new Error('Invalid archive directory');
  let expanded = 0;
  let position = directory;
  for (let i = 0; i < entries; i++) {
    if (bytes.readUInt32LE(position) !== 0x02014b50) throw new Error('Invalid archive member');
    const method = bytes.readUInt16LE(position + 10);
    const length = bytes.readUInt32LE(position + 20);
    const size = bytes.readUInt32LE(position + 24);
    const local = bytes.readUInt32LE(position + 42);
    if (bytes.readUInt32LE(local) !== 0x04034b50 || (bytes.readUInt16LE(position + 8) & 1) || ![0, 8].includes(method)) {
      throw new Error('Unsupported archive member');
    }
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    if (start + length > directory || expanded + size > EXPANDED_LIMIT) throw new Error('Workbook is too large');
    const data = bytes.subarray(start, start + length);
    const actual = method === 0 ? data.length : inflateRawSync(data, { maxOutputLength: Math.max(1, size) }).length;
    if (actual !== size) throw new Error('Invalid archive member size');
    expanded += actual;
    position += 46 + bytes.readUInt16LE(position + 28) + bytes.readUInt16LE(position + 30) + bytes.readUInt16LE(position + 32);
  }
  if (position !== end) throw new Error('Invalid archive directory');
}

type Scalar = string | number | boolean;
export interface WorkbookRow { row: number; read(): Record<string, unknown> }
export async function readWorkbook(file: string, columns: readonly string[], convert: (column: string, value: Scalar) => unknown) {
  const bytes = Buffer.from(file, 'base64');
  if (bytes.length > MAX_IMPORT_BYTES || bytes.toString('base64') !== file) throw new AppError('VALIDATION_FAILED', 'Upload a valid Excel file up to 500 KB');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const workbook = new ExcelJS.Workbook();
  try {
    verifyArchive(bytes);
    await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  } catch {
    throw new AppError('VALIDATION_FAILED', 'Upload a valid, unencrypted Excel workbook within the import limits');
  }
  const data = workbook.getWorksheet('Data');
  if (!data || workbook.worksheets.some((sheet) => !['Data', 'Help'].includes(sheet.name))) {
    throw new AppError('VALIDATION_FAILED', 'Use the template’s Data and Help sheets');
  }
  if (data.columnCount > columns.length || columns.some((column, index) => data.getCell(1, index + 1).value !== column)) {
    throw new AppError('VALIDATION_FAILED', 'Column headings must match the selected template');
  }
  if (data.rowCount > ROW_LIMIT + 1) throw new AppError('VALIDATION_FAILED', `A workbook is limited to ${ROW_LIMIT} rows`);
  const rows: WorkbookRow[] = [];
  data.eachRow((row, index) => {
    if (index === 1) return;
    rows.push({ row: index, read() {
      const values: Record<string, unknown> = {};
      for (const [offset, column] of columns.entries()) {
        const value = row.getCell(offset + 1).value;
        if (value === null || (typeof value === 'string' && !value.trim())) continue;
        if (value instanceof Date && Number.isFinite(value.getTime())) {
          values[column] = convert(column, value.toISOString().slice(0, 10));
        } else if (typeof value === 'string' || typeof value === 'boolean' ||
          (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)) {
          values[column] = convert(column, value);
        } else {
          throw new AppError('VALIDATION_FAILED', `${column}: use a plain value and keep identifiers and precise decimals as text`);
        }
      }
      return values;
    } });
  });
  if (!rows.length) throw new AppError('VALIDATION_FAILED', 'Enter at least one data row');
  return { rows, sha256 };
}

export async function templateWorkbook(columns: readonly string[], example: Record<string, unknown>, notes: readonly string[] = []) {
  const workbook = new ExcelJS.Workbook();
  const data = workbook.addWorksheet('Data', { views: [{ state: 'frozen', ySplit: 1 }] });
  data.columns = columns.map((column) => ({ header: column, key: column, width: Math.max(20, column.length + 2), style: { numFmt: '@' } }));
  data.getRow(1).font = { bold: true };
  data.addRow(example);
  const help = workbook.addWorksheet('Help');
  help.getColumn(1).width = 120;
  help.addRows([
    ['Instructions'], ['Replace the example. Keep the header names and order. Import at most 500 rows and 500 KB per file.'],
    ['Use existing record IDs where indicated. Enter dates as YYYY-MM-DD, decimals with a dot, and booleans as TRUE or FALSE.'],
    ['Store identifiers and decimals as text to preserve leading zeros and precision. Formulas are refused. Leave optional cells blank.'],
    ...notes.map((note) => [note]),
  ]);
  help.getRow(1).font = { bold: true };
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
