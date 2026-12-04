import { sql } from 'drizzle-orm';
import type { Scope } from './department-reports.repo';

const postedJournals = ({ companyId, from, to }: Scope) => sql`
  SELECT id,entry_date,doc_no,event,source_type,source_id,
    CASE WHEN reversal_of IS NULL THEN 1 ELSE -1 END AS direction
  FROM fin.journal_entries
  WHERE company_id=${companyId}::bigint AND entry_date BETWEEN ${from}::date AND ${to}::date
    AND status IN ('POSTED','REVERSED')`;

const arMoney = sql`
  SELECT d.customer_id,l.item_id,j.id AS journal_id,j.entry_date,j.doc_no AS journal,d.doc_no AS source,d.id AS source_id,
    d.kind AS source_type,l.id AS line_id,l.tax_code_id,l.tax_rate,l.net*j.direction AS net,l.tax*j.direction AS tax
  FROM j JOIN fin.ar_documents d ON j.id IN (d.journal_id,d.reverse_journal_id)
  JOIN fin.ar_invoice_lines l ON l.document_id=d.id
  UNION ALL
  SELECT d.customer_id,i.item_id,j.id,j.entry_date,j.doc_no,d.doc_no,d.id,d.kind,l.id,i.tax_code_id,i.tax_rate,
    -l.net*j.direction,-l.tax*j.direction
  FROM j JOIN fin.ar_documents d ON j.id IN (d.journal_id,d.reverse_journal_id)
  JOIN fin.ar_credit_lines l ON l.document_id=d.id JOIN fin.ar_invoice_lines i ON i.id=l.invoice_line_id`;

export function profitability(scope: Scope, dimension: 'product' | 'customer') {
  const group = dimension === 'product' ? sql`m.item_id` : sql`m.customer_id`;
  const source = dimension === 'product' ? sql`master.items` : sql`master.customers`;
  return sql`
    WITH j AS MATERIALIZED (${postedJournals(scope)}), ar AS (${arMoney}), movements AS (
      SELECT customer_id,item_id,net AS revenue,0::numeric AS cogs FROM ar
      UNION ALL
      SELECT s.customer_id,l.item_id,0,-s.value
      FROM inv.stock_movements s JOIN inv.lots l ON l.id=s.lot_id
      WHERE s.company_id=${scope.companyId}::bigint AND s.movement_date BETWEEN ${scope.from}::date AND ${scope.to}::date
        AND EXISTS (
          SELECT FROM j WHERE j.source_type=s.ref_doc_type AND j.source_id=s.ref_doc_id AND j.entry_date=s.movement_date
          AND ((s.movement_type='DISPATCH' AND j.event='DISPATCH') OR (s.movement_type='SALES_RETURN' AND j.event='SALES_RETURN_RECEIPT'))
          AND j.direction=CASE WHEN s.reversal_of IS NULL THEN 1 ELSE -1 END
        )
    )
    SELECT d.id::text AS key,d.code,d.name,round(sum(m.revenue),2)::text AS revenue,
      round(sum(m.cogs),2)::text AS cogs,round(sum(m.revenue-m.cogs),2)::text AS margin
    FROM movements m JOIN ${source} d ON d.id=${group}
    GROUP BY d.id ORDER BY d.code`;
}

export const salesTax = (scope: Scope) => sql`
  WITH j AS MATERIALIZED (${postedJournals(scope)}), ar AS (${arMoney}), tax_rows AS (
    SELECT a.line_id,a.journal_id,a.entry_date,a.journal,a.source,a.source_id,a.source_type,
      coalesce(c.strn,c.ntn) AS registration,c.code AS party,'Output'::text AS direction,a.tax_code_id,a.tax_rate,a.net,a.tax
    FROM ar a JOIN master.customers c ON c.id=a.customer_id WHERE a.tax_code_id IS NOT NULL
    UNION ALL
    SELECT l.id,j.id,j.entry_date,j.doc_no,d.doc_no,d.id,'VENDOR_INVOICE',
      coalesce(v.strn,v.ntn),v.code,'Input',l.tax_code_id,l.tax_rate,l.amount_pkr*j.direction,l.tax_pkr*j.direction
    FROM j JOIN purch.vendor_invoices d ON j.source_type='VENDOR_INVOICE' AND j.source_id=d.id
    JOIN purch.vendor_invoice_lines l ON l.invoice_id=d.id JOIN master.vendors v ON v.id=d.vendor_id
    WHERE l.tax_code_id IS NOT NULL
    UNION ALL
    SELECT l.id,j.id,j.entry_date,j.doc_no,d.doc_no,d.id,'DEBIT_NOTE',
      coalesce(v.strn,v.ntn),v.code,'Input',l.tax_code_id,l.tax_rate,-l.amount_pkr*j.direction,-l.tax_pkr*j.direction
    FROM j JOIN purch.debit_notes d ON j.source_type='DEBIT_NOTE' AND j.source_id=d.id
    JOIN purch.debit_note_lines l ON l.debit_note_id=d.id JOIN master.vendors v ON v.id=d.vendor_id
    WHERE l.tax_code_id IS NOT NULL AND j.event IN ('VENDOR_DEBIT_NOTE','LOT_RETURNED')
    UNION ALL
    SELECT d.id,j.id,j.entry_date,j.doc_no,d.doc_no,d.id,'LANDED_COST',
      coalesce(v.strn,v.ntn),v.code,'Input',NULL,NULL,NULL,d.amount*j.direction
    FROM j JOIN purch.landed_costs d ON j.source_type='LANDED_COST' AND j.source_id=d.id
    JOIN purch.landed_cost_types t ON t.id=d.charge_type_id LEFT JOIN master.vendors v ON v.id=d.vendor_id
    WHERE j.event='IMPORT_TAX' AND t.tax_role='INPUT_TAX'
  )
  SELECT concat_ws(':',r.journal_id,r.source_type,r.line_id) AS key,r.entry_date::text AS date,r.journal_id::text,r.journal,
    r.source_id::text,r.source_type,r.source,r.party,r.registration,r.direction,t.code AS tax_code,
    r.tax_rate::text AS tax_rate,r.net::text AS net,r.tax::text AS tax
  FROM tax_rows r LEFT JOIN master.tax_codes t ON t.id=r.tax_code_id
  ORDER BY r.entry_date,r.journal_id,r.line_id`;

export const withholding = (scope: Scope) => sql`
  WITH j AS MATERIALIZED (${postedJournals(scope)}), tax_rows AS (
    SELECT p.id AS source_id,'VENDOR_PAYMENT'::text AS source_type,p.doc_no AS source,j.id AS journal_id,j.entry_date,j.doc_no AS journal,
      v.code AS party,v.ntn,'Deducted from vendor'::text AS direction,t.code AS tax_code,
      p.wht_rate::text AS tax_rate,coalesce(p.wht_base_pkr,p.pkr_paid)*j.direction AS base,p.wht_amount*j.direction AS tax
    FROM j JOIN purch.vendor_payments p ON j.source_type='VENDOR_PAYMENT' AND j.source_id=p.id
    JOIN master.vendors v ON v.id=p.vendor_id LEFT JOIN master.tax_codes t ON t.id=p.wht_tax_code_id
    WHERE j.event='VENDOR_PAYMENT' AND p.wht_amount<>0
    UNION ALL
    SELECT p.id,'CUSTOMER_RECEIPT',p.doc_no,j.id,j.entry_date,j.doc_no,
      c.code,c.ntn,'Deducted by customer',NULL,NULL,NULL,p.wht_amount*j.direction
    FROM j JOIN fin.ar_documents p ON j.id IN (p.journal_id,p.reverse_journal_id)
    JOIN master.customers c ON c.id=p.customer_id WHERE p.kind='CUSTOMER_RECEIPT' AND p.wht_amount<>0
  )
  SELECT journal_id::text AS key, entry_date::text AS date, journal_id::text, journal, source_id::text,
    source_type, source, party, ntn, direction, tax_code,tax_rate,base::text,tax::text
  FROM tax_rows ORDER BY entry_date,journal_id`;
