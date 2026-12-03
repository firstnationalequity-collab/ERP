ALTER TABLE master.items ADD COLUMN min_stock_qty NUMERIC(18,4)
  CHECK (min_stock_qty >= 0 AND min_stock_qty <> 'NaN'::numeric);

CREATE INDEX m9_min_stock_items_idx ON master.items(company_id, id)
  WHERE status='ACTIVE' AND min_stock_qty IS NOT NULL;
CREATE INDEX m9_min_stock_lots_idx ON inv.lots(company_id, item_id, id) WHERE owner_type='OWN';
CREATE INDEX m9_purchase_journals_idx ON fin.journal_entries(company_id, entry_date, source_id)
  WHERE source_type IN ('VENDOR_INVOICE','DEBIT_NOTE') AND status IN ('POSTED','REVERSED');

CREATE FUNCTION core.dashboard_top_vendors(c BIGINT, starts DATE, ends DATE) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH activity AS MATERIALIZED (
    SELECT source_type,source_id,event,CASE WHEN reversal_of IS NULL THEN 1 ELSE -1 END AS sign
    FROM fin.journal_entries WHERE company_id=c AND entry_date BETWEEN starts AND ends
      AND status IN ('POSTED','REVERSED') AND source_type IN ('VENDOR_INVOICE','DEBIT_NOTE')
  ), purchases AS (
    SELECT i.vendor_id, j.sign*round(i.goods_amount*i.exchange_rate,2) AS amount
    FROM activity j JOIN purch.vendor_invoices i ON i.id=j.source_id AND i.company_id=c
    WHERE j.source_type='VENDOR_INVOICE' AND j.event='VENDOR_INVOICE'
    UNION ALL
    SELECT n.vendor_id,-j.sign*round(n.goods_amount*n.exchange_rate,2)
    FROM activity j JOIN purch.debit_notes n ON n.id=j.source_id AND n.company_id=c
    WHERE j.source_type='DEBIT_NOTE' AND j.event IN ('VENDOR_DEBIT_NOTE','LOT_RETURNED')
  ), ranked AS (
    SELECT vendor_id,sum(amount) AS amount FROM purchases GROUP BY vendor_id HAVING sum(amount)>0
    ORDER BY amount DESC,vendor_id LIMIT 5
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',v.id::text,'name',v.name,'amount',r.amount::text)
    ORDER BY r.amount DESC,v.id),'[]'::jsonb)
  FROM ranked r JOIN master.vendors v ON v.id=r.vendor_id;
$$;

CREATE FUNCTION core.dashboard_min_stock(c BIGINT, d DATE) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH configured AS MATERIALIZED (
    SELECT id,code,name,base_uom_id,min_stock_qty FROM master.items
    WHERE company_id=c AND status='ACTIVE' AND min_stock_qty IS NOT NULL
  ), balances AS (
    SELECT l.item_id,sum(m.qty) AS qty
    FROM configured i JOIN inv.lots l ON l.company_id=c AND l.item_id=i.id AND l.owner_type='OWN'
    JOIN inv.stock_movements m ON m.lot_id=l.id AND m.company_id=c AND m.movement_date<=d
    GROUP BY l.item_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',i.id::text,'code',i.code,'name',i.name,'unit',u.code,
    'minimum',i.min_stock_qty::text,'qty',coalesce(b.qty,0)::numeric(38,4)::text) ORDER BY i.code),'[]'::jsonb)
  FROM configured i JOIN master.uoms u ON u.id=i.base_uom_id LEFT JOIN balances b ON b.item_id=i.id
  WHERE coalesce(b.qty,0)<=i.min_stock_qty;
$$;

CREATE FUNCTION core.dashboard_sales_segments(c BIGINT, starts DATE, ends DATE) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH activity AS MATERIALIZED (
    SELECT a.id,a.customer_id,a.kind,CASE WHEN j.id=a.reverse_journal_id THEN -1 ELSE 1 END AS sign
    FROM fin.journal_entries j JOIN fin.ar_documents a
      ON a.id=j.source_id AND a.company_id=c AND a.kind=j.source_type AND j.id IN (a.journal_id,a.reverse_journal_id)
    WHERE j.company_id=c AND j.source_type IN ('SALES_INVOICE','TOLL_INVOICE','CREDIT_NOTE')
      AND j.status IN ('POSTED','REVERSED') AND j.entry_date BETWEEN starts AND ends
  ), sales AS (
    SELECT a.customer_id,l.item_id,a.sign*l.net AS amount FROM activity a
    JOIN fin.ar_invoice_lines l ON l.document_id=a.id WHERE a.kind IN ('SALES_INVOICE','TOLL_INVOICE')
    UNION ALL
    SELECT a.customer_id,l.item_id,-a.sign*n.net FROM activity a
    JOIN fin.ar_credit_lines n ON n.document_id=a.id JOIN fin.ar_invoice_lines l ON l.id=n.invoice_line_id
    WHERE a.kind='CREDIT_NOTE'
  ), amounts AS (
    SELECT CASE WHEN GROUPING(i.category_id)=0 THEN 'category' WHEN GROUPING(s.item_id)=0 THEN 'product'
      ELSE 'customer' END AS kind, coalesce(i.category_id,s.item_id,s.customer_id) AS id,sum(s.amount) AS amount
    FROM sales s JOIN master.items i ON i.id=s.item_id
    GROUP BY GROUPING SETS ((i.category_id),(s.item_id),(s.customer_id))
  ), groups AS (
    SELECT a.kind,jsonb_agg(jsonb_build_object('id',a.id::text,'name',coalesce(k.name,i.name,u.name),
      'amount',a.amount::text) ORDER BY a.amount DESC,a.id) AS rows
    FROM amounts a LEFT JOIN master.item_categories k ON a.kind='category' AND k.id=a.id
    LEFT JOIN master.items i ON a.kind='product' AND i.id=a.id
    LEFT JOIN master.customers u ON a.kind='customer' AND u.id=a.id GROUP BY a.kind
  )
  SELECT jsonb_build_object('category','[]'::jsonb,'product','[]'::jsonb,'customer','[]'::jsonb)
    || coalesce(jsonb_object_agg(kind,rows),'{}'::jsonb) FROM groups;
$$;

CREATE FUNCTION core.dashboard_ledger_tiles(c BIGINT,d DATE,starts DATE,ends DATE) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH balances AS (
    SELECT a.id,a.code,a.name,a.type,
      coalesce(sum(l.debit-l.credit) FILTER (WHERE j.entry_date<=d),0) AS balance,
      coalesce(sum(l.debit-l.credit) FILTER (WHERE j.entry_date BETWEEN starts AND ends),0) AS period
    FROM fin.journal_entries j JOIN fin.journal_lines l ON l.entry_id=j.id
    JOIN fin.accounts a ON a.id=l.account_id AND a.company_id=c AND a.is_postable
    WHERE j.company_id=c AND j.status IN ('POSTED','REVERSED') AND j.entry_date<=greatest(d,ends)
    GROUP BY a.id,a.code,a.name,a.type
  ), expenses AS (
    SELECT id,code,name,period FROM balances WHERE type='EXPENSE' AND period>0 ORDER BY period DESC,id LIMIT 5
  )
  SELECT jsonb_build_object('balanceSheet',jsonb_build_object(
    'assets',coalesce(sum(balance) FILTER (WHERE type='ASSET'),0)::numeric(38,2)::text,
    'liabilities',coalesce(-sum(balance) FILTER (WHERE type='LIABILITY'),0)::numeric(38,2)::text,
    'equity',coalesce(-sum(balance) FILTER (WHERE type IN ('EQUITY','INCOME','EXPENSE')),0)::numeric(38,2)::text),
    'topExpenses',coalesce((SELECT jsonb_agg(jsonb_build_object('id',id::text,'code',code,'name',name,'amount',period::text)
      ORDER BY period DESC,id) FROM expenses),'[]'::jsonb)) FROM balances;
$$;

CREATE FUNCTION core.management_dashboard(c BIGINT,u BIGINT,d DATE,p TEXT[],starts DATE,ends DATE)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT core.management_dashboard(c,u,d,p) || jsonb_build_object('period',jsonb_build_object('from',starts,'to',ends))
    || jsonb_strip_nulls(jsonb_build_object(
      'topVendors',CASE WHEN 'vendors'=ANY(p) THEN core.dashboard_top_vendors(c,starts,ends) END,
      'minimumStock',CASE WHEN 'inventory'=ANY(p) THEN core.dashboard_min_stock(c,d) END,
      'salesSegments',CASE WHEN 'sales'=ANY(p) THEN core.dashboard_sales_segments(c,starts,ends) END))
    || CASE WHEN 'ledgerTiles'=ANY(p) THEN core.dashboard_ledger_tiles(c,d,starts,ends) ELSE '{}'::jsonb END;
$$;
