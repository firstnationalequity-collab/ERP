import { describe, expect, it } from 'vitest';
import { cents, fromCents, parseStatementCsv } from './BankReconciliationPage';

describe('bank statement import (FIN-02)', () => {
  it('reads DD-MM-YYYY rows with quoted descriptions, skips the header, and reports bad rows', () => {
    const r = parseStatementCsv('Date,Description,Reference,Amount\n05-10-2026,"Deposit, cheque",CHQ 1,"250,000.50"\n2026-10-12,Charges,,-1200\n\n32/10/2026,x,,1\n13-10-2026,Zero,,0.00');
    expect(r.lines).toEqual([
      { txnDate: '2026-10-05', description: 'Deposit, cheque', reference: 'CHQ 1', amount: '250000.50' },
      { txnDate: '2026-10-12', description: 'Charges', reference: null, amount: '-1200' },
    ]);
    expect(r.errors).toEqual(['Row 5: date "32/10/2026" (use DD-MM-YYYY)', 'Row 6: amount "0.00"']);
  });

  it('adds money exactly in paisa', () => {
    expect(fromCents(cents('0.1') + cents('0.2'))).toBe('0.30');
    expect(fromCents(cents('-1200') + cents('1199.99'))).toBe('-0.01');
    expect(fromCents(cents('5000.00') - cents('5000'))).toBe('0.00');
  });
});
