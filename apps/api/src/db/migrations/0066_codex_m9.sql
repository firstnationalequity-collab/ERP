-- Indexed, read-only reporting projections. Existing source records remain authoritative.
CREATE INDEX m9_lookup_po ON purch.purchase_orders(company_id,lower(doc_no) text_pattern_ops);
CREATE INDEX m9_lookup_grn ON purch.grns(company_id,lower(doc_no) text_pattern_ops);
CREATE INDEX m9_lookup_lot ON inv.lots(company_id,lower(lot_no) text_pattern_ops);
CREATE INDEX m9_lookup_batch ON prod.production_orders(company_id,lower(batch_no) text_pattern_ops);
CREATE INDEX m9_lookup_so ON sales.sales_orders(company_id,lower(doc_no) text_pattern_ops);
CREATE INDEX m9_lookup_do ON sales.delivery_orders(company_id,lower(doc_no) text_pattern_ops);
CREATE INDEX m9_lookup_si ON fin.ar_documents(company_id,lower(doc_no) text_pattern_ops);
CREATE INDEX m9_lookup_jv ON fin.journal_entries(company_id,lower(doc_no) text_pattern_ops);
CREATE INDEX m9_lookup_dev ON qa.deviations(company_id,lower(doc_no) text_pattern_ops);
CREATE INDEX m9_lookup_oos ON qc.oos_investigations(company_id,lower(doc_no) text_pattern_ops);
CREATE INDEX m9_lookup_coa ON qc.coas(company_id,lower(doc_no) text_pattern_ops);
CREATE INDEX m9_lot_parent_idx ON inv.lots(company_id,parent_lot_id) WHERE parent_lot_id IS NOT NULL;
CREATE INDEX m9_picks_lot_idx ON sales.delivery_picks(lot_id,line_id);
CREATE INDEX m9_sample_lot_idx ON qc.sample_requests(lot_id,id);
CREATE INDEX m9_issues_order_idx ON prod.material_issues(order_id,order_lot_id);
CREATE INDEX m9_plan_lot_idx ON prod.production_order_lots(lot_id,order_id);
CREATE INDEX m9_output_lot_idx ON prod.production_outputs(lot_id,order_id) WHERE status='VERIFIED';

CREATE FUNCTION core.number_lookup(c BIGINT, prefix TEXT, exact TEXT, kinds TEXT[])
RETURNS TABLE(kind TEXT,id TEXT,number TEXT) LANGUAGE sql STABLE AS $$
  SELECT x.kind,x.id,x.number FROM (
  (SELECT 'PO'::text,t.id::text,t.doc_no FROM purch.purchase_orders t
    WHERE 'PO'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'GRN'::text,t.id::text,t.doc_no FROM purch.grns t
    WHERE 'GRN'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'LOT'::text,t.id::text,t.lot_no FROM inv.lots t
    WHERE 'LOT'=ANY(kinds) AND t.company_id=c AND lower(t.lot_no) LIKE prefix
    ORDER BY (lower(t.lot_no)=exact) DESC,lower(t.lot_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'BATCH'::text,t.id::text,t.batch_no FROM prod.production_orders t
    WHERE 'BATCH'=ANY(kinds) AND t.company_id=c AND lower(t.batch_no) LIKE prefix
    ORDER BY (lower(t.batch_no)=exact) DESC,lower(t.batch_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'SO'::text,t.id::text,t.doc_no FROM sales.sales_orders t
    WHERE 'SO'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'DO'::text,t.id::text,t.doc_no FROM sales.delivery_orders t
    WHERE 'DO'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'SI'::text,t.id::text,t.doc_no FROM fin.ar_documents t
    WHERE 'SI'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix AND t.kind IN ('SALES_INVOICE','TOLL_INVOICE')
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'CN'::text,t.id::text,t.doc_no FROM fin.ar_documents t
    WHERE 'CN'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix AND t.kind='CREDIT_NOTE'
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'JV'::text,t.id::text,t.doc_no FROM fin.journal_entries t
    WHERE 'JV'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix AND t.source_type='MANUAL'
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'DEV'::text,t.id::text,t.doc_no FROM qa.deviations t
    WHERE 'DEV'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'OOS'::text,t.id::text,t.doc_no FROM qc.oos_investigations t
    WHERE 'OOS'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  UNION ALL
  (SELECT 'COA'::text,t.id::text,t.doc_no FROM qc.coas t
    WHERE 'COA'=ANY(kinds) AND t.company_id=c AND lower(t.doc_no) LIKE prefix AND NOT EXISTS (SELECT FROM qc.coas newer WHERE newer.supersedes_id=t.id)
    ORDER BY (lower(t.doc_no)=exact) DESC,lower(t.doc_no),t.id LIMIT 25)
  ) x(kind,id,number) ORDER BY (lower(x.number)=exact) DESC,lower(x.number),x.kind,x.id LIMIT 25;
$$;

CREATE FUNCTION core.trace_lot(c BIGINT, lot BIGINT) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('id',l.id::text,'number',l.lot_no,'item',i.name,'itemCode',i.code,'itemType',i.type,
    'status',l.status,'unit',u.code,'expiry',l.expiry_date,'retest',l.retest_date,'manufacturer',l.manufacturer,
    'assay',l.assay_pct::text)
  FROM inv.lots l JOIN master.items i ON i.id=l.item_id JOIN master.uoms u ON u.id=i.base_uom_id
  WHERE l.company_id=c AND l.id=lot;
$$;

CREATE FUNCTION core.trace_qc(c BIGINT, lot BIGINT) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'coas',coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id::text,'number',a.doc_no,'version',a.version)
      ORDER BY a.doc_no,a.version DESC) FROM qc.coas a WHERE a.company_id=c AND a.lot_id=lot),'[]'::jsonb),
    'results',coalesce((SELECT jsonb_agg(jsonb_build_object('sampleId',q.id::text,'test',t.name,
      'value',coalesce(r.numeric_value::text,r.text_value),'passed',r.passed,
      'reviewed',v.id IS NOT NULL,'invalidated',qc.result_invalidated(r.id)) ORDER BY q.id,r.id)
      FROM qc.sample_requests q JOIN qc.results r ON r.sample_request_id=q.id JOIN qc.spec_tests t ON t.id=r.spec_test_id
      LEFT JOIN qc.result_reviews v ON v.result_id=r.id WHERE q.company_id=c AND q.lot_id=lot),'[]'::jsonb),
    'oos',coalesce((SELECT jsonb_agg(jsonb_build_object('id',o.id::text,'number',o.doc_no,'status',o.status)
      ORDER BY o.id) FROM qc.oos_investigations o WHERE o.company_id=c AND o.lot_id=lot),'[]'::jsonb));
$$;

CREATE FUNCTION core.trace_batch(c BIGINT, batch BIGINT) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('id',b.id::text,'number',b.batch_no,'product',i.name,'status',b.status,
    'formulaId',f.id::text,'formulaVersion',f.version,
    'records',coalesce((SELECT jsonb_agg(jsonb_build_object('id',r.id::text,'version',r.version,'status',r.status)
      ORDER BY r.version DESC) FROM prod.batch_records r WHERE r.company_id=c AND r.order_id=b.id),'[]'::jsonb),
    'deviations',coalesce((SELECT jsonb_agg(jsonb_build_object('id',v.id::text,'number',v.doc_no,'status',v.status,'category',v.category)
      ORDER BY v.id) FROM qa.deviations v WHERE v.company_id=c AND v.order_id=b.id),'[]'::jsonb),
    'outputs',coalesce((SELECT jsonb_agg(core.trace_lot(c,o.lot_id) || jsonb_build_object('qc',core.trace_qc(c,o.lot_id)) ORDER BY o.lot_id)
      FROM prod.production_outputs o WHERE o.company_id=c AND o.order_id=b.id AND o.status='VERIFIED'),'[]'::jsonb),
    'materials',coalesce((SELECT jsonb_agg(core.trace_lot(c,m.lot_id) ||
      jsonb_build_object('issued',m.issued::text,'returned',m.returned::text,'planPotency',m.potency::text,'qc',core.trace_qc(c,m.lot_id),
        'receipt',CASE WHEN g.id IS NOT NULL THEN jsonb_build_object('id',g.id::text,'number',g.doc_no,
          'vendor',v.name,'manufacturer',gl.manufacturer,'manufacturerBatch',gl.mfr_batch_no) END) ORDER BY m.lot_id)
      FROM (SELECT plan.lot_id,max(plan.potency_pct) AS potency,sum(a.qty) FILTER (WHERE a.kind='ISSUE') AS issued,
        coalesce(sum(a.qty) FILTER (WHERE a.kind='RETURN'),0)::numeric(38,4) AS returned
        FROM prod.material_issues a JOIN prod.production_order_lots plan ON plan.id=a.order_lot_id
        WHERE a.company_id=c AND a.order_id=b.id GROUP BY plan.lot_id HAVING bool_or(a.kind='ISSUE')) m
      LEFT JOIN purch.grn_lines gl ON gl.lot_id=m.lot_id AND gl.company_id=c
      LEFT JOIN purch.grns g ON g.id=gl.grn_id LEFT JOIN master.vendors v ON v.id=g.vendor_id),'[]'::jsonb))
  FROM prod.production_orders b JOIN master.master_formulas f ON f.id=b.formula_id
    JOIN master.products p ON p.id=b.product_id JOIN master.items i ON i.id=p.item_id
  WHERE b.company_id=c AND b.id=batch;
$$;

CREATE FUNCTION core.trace_graph(c BIGINT, root_kind TEXT, target BIGINT, d DATE) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH RECURSIVE ancestors(id,parent) AS (
    SELECT l.id,l.parent_lot_id FROM inv.lots l WHERE root_kind='LOT' AND l.company_id=c AND l.id=target
    UNION SELECT l.id,l.parent_lot_id FROM inv.lots l JOIN ancestors a ON a.parent=l.id WHERE l.company_id=c
  ), selected AS (
    SELECT core.trace_lot(c,target) AS lot WHERE root_kind='LOT'
  ), batches(id) AS (
    SELECT b.id FROM prod.production_orders b WHERE root_kind='BATCH' AND b.company_id=c AND b.id=target
    UNION
    SELECT o.order_id FROM prod.production_outputs o JOIN ancestors a ON a.id=o.lot_id WHERE o.company_id=c AND o.status='VERIFIED'
    UNION
    SELECT plan.order_id FROM prod.production_order_lots plan JOIN prod.material_issues m ON m.order_lot_id=plan.id
      WHERE root_kind='LOT' AND plan.company_id=c AND plan.lot_id=target AND m.kind='ISSUE'
  ), affected(id) AS (
    (SELECT o.lot_id FROM prod.production_outputs o JOIN batches b ON b.id=o.order_id WHERE o.company_id=c AND o.status='VERIFIED'
     UNION
     SELECT l.id FROM inv.lots l JOIN master.items i ON i.id=l.item_id WHERE root_kind='LOT' AND l.company_id=c AND l.id=target AND i.type='FG')
    UNION SELECT l.id FROM inv.lots l JOIN affected a ON a.id=l.parent_lot_id WHERE l.company_id=c
  ), dispatched AS MATERIALIZED (
    SELECT p.lot_id,l.delivery_id,l.id AS line_id,so.customer_id,sum(p.qty) AS qty
    FROM affected a JOIN sales.delivery_picks p ON p.lot_id=a.id JOIN sales.delivery_lines l ON l.id=p.line_id
    JOIN sales.delivery_orders dd ON dd.id=l.delivery_id JOIN sales.sales_orders so ON so.id=dd.order_id
    WHERE dd.company_id=c AND dd.status='DISPATCHED' GROUP BY p.lot_id,l.delivery_id,l.id,so.customer_id
  ), grouped AS (
    SELECT lot_id,delivery_id,customer_id,sum(qty) AS qty FROM dispatched GROUP BY lot_id,delivery_id,customer_id
  ), invoice_documents AS (
    SELECT k.lot_id,k.delivery_id, ar.id,ar.doc_no,ar.status,sum(k.qty) AS qty,u.code AS unit
    FROM dispatched k JOIN fin.ar_invoice_lines l ON l.delivery_line_id=k.line_id
    JOIN fin.ar_documents ar ON ar.id=l.document_id JOIN inv.lots il ON il.id=k.lot_id
    JOIN master.items i ON i.id=il.item_id JOIN master.uoms u ON u.id=i.base_uom_id
    WHERE ar.company_id=c AND ar.status IN ('POSTED','REVERSED')
    GROUP BY k.lot_id,k.delivery_id,ar.id,u.code
  ), invoice_groups AS (
    SELECT lot_id,delivery_id,jsonb_agg(jsonb_build_object('id',id::text,'number',doc_no,'quantity',qty::text,
      'unit',unit,'status',status) ORDER BY doc_no) AS invoices
    FROM invoice_documents GROUP BY lot_id,delivery_id
  ), document AS (
    SELECT target AS id, (SELECT lot->>'number' FROM selected) AS number WHERE root_kind='LOT'
    UNION ALL
    SELECT b.id,b.batch_no FROM batches t JOIN prod.production_orders b ON b.id=t.id
      WHERE root_kind='BATCH' AND t.id=target
  )
  SELECT jsonb_build_object('target',jsonb_build_object('kind',root_kind,'id',t.id::text,'number',t.number),'asOf',d,
    'lot',(SELECT lot FROM selected),'lotQc',CASE WHEN root_kind='LOT' THEN core.trace_qc(c,target) END,
    'batches',coalesce((SELECT jsonb_agg(core.trace_batch(c,b.id) ORDER BY b.id) FROM batches b),'[]'::jsonb),
    'affectedLots',coalesce((SELECT jsonb_agg(core.trace_lot(c,a.id) ORDER BY a.id) FROM affected a),'[]'::jsonb),
    'deliveries',coalesce((
      SELECT jsonb_agg(jsonb_build_object('lotId',g.lot_id::text,'deliveryId',g.delivery_id::text,'number',dd.doc_no,
        'customerId',g.customer_id::text,'customer',p.name,'quantity',g.qty::text,'contact',NULL,'address',addr.address,
        'invoices',coalesce(ig.invoices,'[]'::jsonb)) ORDER BY p.name,dd.doc_no,g.lot_id)
      FROM grouped g JOIN master.customers p ON p.id=g.customer_id JOIN sales.delivery_orders dd ON dd.id=g.delivery_id
      LEFT JOIN invoice_groups ig ON ig.lot_id=g.lot_id AND ig.delivery_id=g.delivery_id
      LEFT JOIN LATERAL (SELECT concat_ws(', ',a.line1,a.line2,a.city,a.province) AS address
        FROM master.customer_addresses a WHERE a.company_id=c AND a.customer_id=p.id AND a.is_active
        ORDER BY (a.type='SHIPPING') DESC,a.is_default DESC,a.id LIMIT 1) addr ON true
    ),'[]'::jsonb))
  FROM document t WHERE t.number IS NOT NULL;
$$;

CREATE INDEX dashboard_period_reopen_idx ON core.status_history(company_id, at DESC)
  WHERE entity_table='core.fiscal_periods' AND from_status='CLOSED' AND to_status='OPEN';
CREATE INDEX dashboard_approvals_idx ON core.approvals(company_id, doc_type, created_at) WHERE status='PENDING';
CREATE INDEX m9_credit_document_idx ON fin.ar_credit_lines(document_id);
CREATE INDEX dashboard_ar_journals_idx ON fin.journal_entries(company_id, entry_date, source_id)
  WHERE source_type IN ('SALES_INVOICE','TOLL_INVOICE','CREDIT_NOTE') AND status IN ('POSTED','REVERSED');
CREATE INDEX dashboard_lot_expiry_idx ON inv.lots(company_id, expiry_date);
CREATE INDEX dashboard_releases_idx ON qa.batch_releases(company_id, created_at) WHERE decision='RELEASED_FOR_SALE';
CREATE INDEX dashboard_fbr_failed_idx ON fin.fbr_submissions(company_id) WHERE status='FAILED';

CREATE FUNCTION core.dashboard_sales(c BIGINT, d DATE) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH bounds AS (
    SELECT date_trunc('month',d)::date AS month_start,
      (date_trunc('year',d - interval '6 months') + interval '6 months')::date AS year_start
  ), activity AS MATERIALIZED (
    SELECT j.entry_date,a.id,a.customer_id,
      (CASE WHEN a.kind='CREDIT_NOTE' THEN -1 ELSE 1 END) *
      (CASE WHEN j.id=a.reverse_journal_id THEN -1 ELSE 1 END) AS sign
    FROM fin.journal_entries j JOIN fin.ar_documents a
      ON a.id=j.source_id AND a.company_id=c AND a.kind=j.source_type AND j.id IN (a.journal_id,a.reverse_journal_id)
    CROSS JOIN bounds b
    WHERE j.company_id=c AND j.source_type IN ('SALES_INVOICE','TOLL_INVOICE','CREDIT_NOTE')
      AND j.status IN ('POSTED','REVERSED') AND j.entry_date BETWEEN b.year_start AND d
  ), ids AS (SELECT DISTINCT id FROM activity), amounts AS (
    SELECT l.document_id,sum(l.net) AS amount FROM ids JOIN fin.ar_invoice_lines l ON l.document_id=ids.id GROUP BY l.document_id
    UNION ALL SELECT l.document_id,sum(l.net) FROM ids JOIN fin.ar_credit_lines l ON l.document_id=ids.id GROUP BY l.document_id
  ), revenue AS (
    SELECT a.entry_date,a.customer_id,a.sign*m.amount AS amount FROM activity a JOIN amounts m ON m.document_id=a.id
  ), ranked AS (
    SELECT r.customer_id, sum(r.amount) AS net FROM revenue r CROSS JOIN bounds b
    WHERE r.entry_date>=b.month_start GROUP BY r.customer_id HAVING sum(r.amount)>0
    ORDER BY net DESC, r.customer_id LIMIT 5
  )
  SELECT jsonb_build_object(
    'today',coalesce(sum(amount) FILTER (WHERE entry_date=d),0)::numeric(38,2)::text,
    'month',coalesce(sum(amount) FILTER (WHERE entry_date>=b.month_start),0)::numeric(38,2)::text,
    'year',coalesce(sum(amount),0)::numeric(38,2)::text,
    'top',coalesce((SELECT jsonb_agg(jsonb_build_object('id',r.customer_id::text,'name',p.name,'amount',r.net::text)
      ORDER BY r.net DESC,r.customer_id) FROM ranked r JOIN master.customers p ON p.id=r.customer_id),'[]'::jsonb))
  FROM revenue CROSS JOIN bounds b;
$$;

CREATE FUNCTION core.dashboard_receivables(c BIGINT, d DATE) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH in_force AS MATERIALIZED (
    SELECT ar.id,ar.kind,ar.invoice_id,ar.due_date,ar.total
    FROM fin.ar_documents ar JOIN fin.journal_entries j ON j.id=ar.journal_id
      LEFT JOIN fin.journal_entries r ON r.id=ar.reverse_journal_id
    WHERE ar.company_id=c AND j.entry_date<=d AND (r.id IS NULL OR r.entry_date>d)
  ), offsets AS (
    SELECT invoice_id,sum(amount) AS amount FROM (
      SELECT i.invoice_id,i.total AS amount FROM in_force i WHERE i.kind='CREDIT_NOTE'
      UNION ALL SELECT a.invoice_id,a.amount FROM fin.ar_allocations a JOIN in_force r ON r.id=a.receipt_id WHERE r.kind='CUSTOMER_RECEIPT'
    ) x GROUP BY invoice_id
  ), open_items AS (
    SELECT ar.due_date, ar.total-coalesce(o.amount,0) AS amount FROM in_force ar LEFT JOIN offsets o ON o.invoice_id=ar.id
    WHERE ar.kind IN ('SALES_INVOICE','TOLL_INVOICE')
  )
  SELECT jsonb_build_object(
    'total',coalesce(sum(amount),0)::numeric(38,2)::text,
    'overdue',coalesce(sum(amount) FILTER (WHERE due_date<d),0)::numeric(38,2)::text,
    'buckets',jsonb_build_array(
      coalesce(sum(amount) FILTER (WHERE d-due_date<=30),0)::numeric(38,2)::text,
      coalesce(sum(amount) FILTER (WHERE d-due_date BETWEEN 31 AND 60),0)::numeric(38,2)::text,
      coalesce(sum(amount) FILTER (WHERE d-due_date BETWEEN 61 AND 90),0)::numeric(38,2)::text,
      coalesce(sum(amount) FILTER (WHERE d-due_date>90),0)::numeric(38,2)::text))
  FROM open_items WHERE amount>0;
$$;

CREATE FUNCTION core.dashboard_payables(c BIGINT,d DATE) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH paid AS (
    SELECT a.invoice_id,sum(a.foreign_amount) AS fx,sum(a.carrying_pkr) AS pkr
    FROM purch.payment_allocations a JOIN purch.vendor_payments p ON p.id=a.payment_id
    WHERE p.company_id=c AND p.posting_date<=d AND (p.status='POSTED' OR (p.status='REVERSED' AND p.reversal_date>d))
    GROUP BY a.invoice_id
  ), credited AS (
    SELECT n.invoice_id,sum(n.total_amount) AS fx,sum(n.total_pkr) AS pkr FROM purch.debit_notes n
    WHERE n.company_id=c AND n.posting_date<=d AND (n.status='POSTED' OR (n.status='REVERSED' AND n.reversal_date>d))
    GROUP BY n.invoice_id
  ), open_items AS (
    SELECT i.due_date,i.total_pkr-coalesce(p.pkr,0)-coalesce(n.pkr,0) AS amount
    FROM purch.vendor_invoices i LEFT JOIN paid p ON p.invoice_id=i.id LEFT JOIN credited n ON n.invoice_id=i.id
    WHERE i.company_id=c AND i.posting_date<=d AND (i.status='POSTED' OR (i.status='REVERSED' AND i.reversal_date>d))
      AND i.total_amount-coalesce(p.fx,0)-coalesce(n.fx,0)>0
  )
  SELECT jsonb_build_object('total',coalesce(sum(amount),0)::numeric(38,2)::text,
    'dueSoon',coalesce(sum(amount) FILTER (WHERE due_date BETWEEN d AND d+7),0)::numeric(38,2)::text,
    'overdue',coalesce(sum(amount) FILTER (WHERE due_date<d),0)::numeric(38,2)::text) FROM open_items;
$$;

CREATE FUNCTION core.dashboard_inventory(c BIGINT,d DATE,with_cost BOOLEAN) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH ledger AS MATERIALIZED (
    SELECT m.lot_id,sum(m.qty) AS qty,sum(m.value) AS value
    FROM inv.stock_movements m WHERE m.company_id=c AND m.movement_date<=d GROUP BY m.lot_id
  ), classes AS (
    SELECT i.type,sum(ledger.value) AS value FROM ledger JOIN inv.lots l ON l.id=ledger.lot_id
      JOIN master.items i ON i.id=l.item_id GROUP BY i.type
  ), soon AS MATERIALIZED (
    SELECT l.id,l.lot_no,l.expiry_date,i.name,i.type,u.code AS unit,ledger.qty,ledger.value
    FROM inv.lots l JOIN ledger ON ledger.lot_id=l.id JOIN master.items i ON i.id=l.item_id
      JOIN master.uoms u ON u.id=i.base_uom_id
    WHERE l.company_id=c AND l.expiry_date BETWEEN d AND d+90 AND ledger.qty>0
  ), gl AS (
    SELECT coalesce(sum(l.debit-l.credit),0) AS value FROM fin.journal_entries j JOIN fin.journal_lines l ON l.entry_id=j.id
    WHERE with_cost AND j.company_id=c AND j.entry_date<=d AND j.status IN ('POSTED','REVERSED')
      AND EXISTS (SELECT FROM fin.posting_rules r WHERE r.company_id=c AND r.account_id=l.account_id AND r.account_role='INVENTORY')
  )
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'categories',CASE WHEN with_cost THEN coalesce((SELECT jsonb_object_agg(type,value::text) FROM classes),'{}'::jsonb) END,
    'total',CASE WHEN with_cost THEN (SELECT coalesce(sum(value),0)::numeric(38,2)::text FROM ledger) END,
    'gl',CASE WHEN with_cost THEN (SELECT value::numeric(38,2)::text FROM gl) END,
    'expiringCount',(SELECT count(*) FROM soon),
    'expiringValue',CASE WHEN with_cost THEN (SELECT coalesce(sum(value),0)::numeric(38,2)::text FROM soon) END,
    'retestCount',(SELECT count(*) FROM inv.lots l WHERE l.company_id=c AND l.status='RETEST_DUE')));
$$;

CREATE FUNCTION core.dashboard_lots(c BIGINT,d DATE,mode TEXT,with_cost BOOLEAN,lim INTEGER,skip INTEGER)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH listed AS MATERIALIZED (
    SELECT l.id,l.lot_no,i.name,u.code AS unit,
      CASE WHEN mode='expiry' THEN l.expiry_date ELSE l.retest_date END AS deadline
    FROM inv.lots l JOIN master.items i ON i.id=l.item_id JOIN master.uoms u ON u.id=i.base_uom_id
    WHERE l.company_id=c AND (mode='expiry' AND l.expiry_date BETWEEN d AND d+90 OR mode='retest' AND l.status='RETEST_DUE')
  ), balances AS (
    SELECT m.lot_id,sum(m.qty) AS qty,sum(m.value) AS value
    FROM inv.stock_movements m JOIN listed l ON l.id=m.lot_id
    WHERE m.company_id=c AND m.movement_date<=d GROUP BY m.lot_id
  ), candidates AS MATERIALIZED (
    SELECT l.*,coalesce(b.qty,0)::numeric(38,4) AS qty,coalesce(b.value,0)::numeric(38,2) AS value
    FROM listed l LEFT JOIN balances b ON b.lot_id=l.id WHERE mode='retest' OR b.qty>0
  )
  SELECT jsonb_build_object('total',(SELECT count(*) FROM candidates),
    'items',coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',id::text,'number',lot_no,
      'name',name,'unit',unit,'date',deadline,'qty',qty::text,'value',CASE WHEN with_cost THEN value::text END)) ORDER BY deadline,id)
      FROM (SELECT * FROM candidates ORDER BY deadline,id LIMIT lim OFFSET skip) x),'[]'::jsonb));
$$;

CREATE FUNCTION core.management_dashboard(c BIGINT,u BIGINT,d DATE,p TEXT[]) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'asOf',d,
    'sales',CASE WHEN 'sales'=ANY(p) THEN core.dashboard_sales(c,d) END,
    'receivables',CASE WHEN 'ar'=ANY(p) THEN core.dashboard_receivables(c,d) END,
    'payables',CASE WHEN 'ap'=ANY(p) THEN core.dashboard_payables(c,d) END,
    'cash',CASE WHEN 'cash'=ANY(p) THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',id::text,'code',code,'name',name,'amount',amount::text) ORDER BY code)
      FROM (SELECT a.id,a.code,a.name,coalesce(sum(l.debit-l.credit) FILTER (WHERE j.id IS NOT NULL),0)::numeric(38,2) AS amount
        FROM fin.accounts a LEFT JOIN fin.journal_lines l ON l.account_id=a.id
          LEFT JOIN fin.journal_entries j ON j.id=l.entry_id AND j.company_id=c AND j.entry_date<=d AND j.status IN ('POSTED','REVERSED')
        WHERE a.company_id=c AND EXISTS (SELECT FROM fin.posting_rules r WHERE r.company_id=c AND r.account_id=a.id AND r.account_role='BANK')
        GROUP BY a.id) banks),'[]'::jsonb) END,
    'creditHold',CASE WHEN 'credit'=ANY(p) THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',id::text,'name',name,'count',n) ORDER BY name,id)
      FROM (SELECT a.id,a.name,count(*) AS n FROM sales.sales_orders o JOIN master.customers a ON a.id=o.customer_id
        WHERE o.company_id=c AND o.status='ON_CREDIT_HOLD' GROUP BY a.id) hold),'[]'::jsonb) END,
    'inventory',CASE WHEN 'inventory'=ANY(p) THEN core.dashboard_inventory(c,d,'inventoryCost'=ANY(p)) END,
    'batches',CASE WHEN 'production'=ANY(p) THEN (
      SELECT jsonb_build_object('planned',count(*) FILTER (WHERE b.status='PLANNED'),
        'inProcess',count(*) FILTER (WHERE b.status='IN_PROCESS'),'awaitingQa', count(*) FILTER (WHERE b.status='AWAITING_QA'),
        'released', (SELECT count(*) FROM qa.batch_releases r WHERE r.company_id=c AND r.decision='RELEASED_FOR_SALE'
          AND r.created_at >= (date_trunc('month',d)::timestamp AT TIME ZONE 'Asia/Karachi')
          AND r.created_at < ((d+1)::timestamp AT TIME ZONE 'Asia/Karachi')))
      FROM prod.production_orders b WHERE b.company_id=c) END,
    'qc',CASE WHEN 'qc'=ANY(p) THEN jsonb_build_object(
      'samples',(SELECT count(*) FROM qc.sample_requests s WHERE s.company_id=c AND s.status='OPEN'),
      'oos',(SELECT count(*) FROM qc.oos_investigations o WHERE o.company_id=c AND o.status='OPEN')) END,
    'deviations',CASE WHEN 'qa'=ANY(p) THEN (SELECT count(*) FROM qa.deviations v WHERE v.company_id=c AND v.status<>'CLOSED') END,
    'approvals',CASE WHEN 'approvals'=ANY(p) OR 'allApprovals'=ANY(p) THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('type',doc_type,'underTwoDays',young,'twoToSevenDays',middle,'overSevenDays',old)
        ORDER BY doc_type)
      FROM (SELECT a.doc_type,
        count(*) FILTER (WHERE d-(a.created_at AT TIME ZONE 'Asia/Karachi')::date<2) AS young,
        count(*) FILTER (WHERE d-(a.created_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN 2 AND 7) AS middle,
        count(*) FILTER (WHERE d-(a.created_at AT TIME ZONE 'Asia/Karachi')::date>7) AS old
        FROM core.approvals a WHERE a.company_id=c AND a.status='PENDING' AND ('allApprovals'=ANY(p) OR
          (a.requested_by<>u AND EXISTS (SELECT FROM core.approval_steps s JOIN core.user_roles ur ON ur.role_id=s.role_id
            JOIN core.roles r ON r.id=s.role_id WHERE s.approval_id=a.id AND s.status='PENDING'
              AND ur.user_id=u AND ur.company_id=c AND r.is_active)
           AND NOT EXISTS (SELECT FROM core.approval_steps s WHERE s.approval_id=a.id AND s.acted_by=u)))
        GROUP BY a.doc_type) scope),'[]'::jsonb) END,
    'reopened',CASE WHEN 'periods'=ANY(p) THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',f.id::text,'name',f.name,'at',h.at,'by',a.full_name,'reason',h.reason) ORDER BY h.at DESC)
      FROM core.status_history h JOIN core.fiscal_periods f ON f.id::text=h.entity_id AND f.company_id=c
      JOIN core.users a ON a.id=h.actor_id
      WHERE h.company_id=c AND h.entity_table='core.fiscal_periods' AND h.from_status='CLOSED' AND h.to_status='OPEN'
        AND h.at >= ((d-29)::timestamp AT TIME ZONE 'Asia/Karachi') AND h.at < ((d+1)::timestamp AT TIME ZONE 'Asia/Karachi')),'[]'::jsonb) END,
    'fbrFailed',CASE WHEN 'alerts'=ANY(p) THEN (SELECT count(*) FROM fin.fbr_submissions f WHERE f.company_id=c AND f.status='FAILED') END,
    'taxUnconfirmed',CASE WHEN 'alerts'=ANY(p) THEN (SELECT count(*) FROM master.tax_codes t WHERE t.company_id=c AND t.is_active AND
      (t.is_placeholder OR (t.kind='WITHHOLDING' AND (NOT t.wht_base_confirmed OR t.non_filer_rate IS NULL)))) END,
    'placeholdersInUse',CASE WHEN 'alerts'=ANY(p) THEN (SELECT count(*) FROM fin.accounts a WHERE a.company_id=c AND a.is_placeholder
      AND EXISTS (SELECT FROM fin.journal_lines l JOIN fin.journal_entries j ON j.id=l.entry_id WHERE l.account_id=a.id
        AND j.company_id=c AND j.status IN ('POSTED','REVERSED') AND j.entry_date<=d)) END
  ));
$$;
