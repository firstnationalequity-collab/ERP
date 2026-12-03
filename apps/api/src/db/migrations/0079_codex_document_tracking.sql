CREATE FUNCTION core.tracking_stage(id BIGINT, number TEXT, state TEXT, day DATE)
RETURNS JSONB LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN id IS NOT NULL THEN jsonb_build_object('id',id::text,'number',number,'status',state,'date',day) END;
$$;

-- One row per linked path. The outer joins retain requests and orders that have not reached the next step.
CREATE FUNCTION core.procurement_tracking(c BIGINT, starts DATE, ends DATE)
RETURNS TABLE(row_key TEXT, report_date DATE, party TEXT, item TEXT, stages JSONB)
LANGUAGE sql STABLE AS $$
  WITH lines AS (
    SELECT pl.company_id, pl.id AS po_line_id, pl.po_id, pl.item_id,
      coalesce(pl.pr_line_id,pl.released_pr_line_id) AS pr_line_id
    FROM purch.po_lines pl WHERE pl.company_id=c
  ), requests AS (
    SELECT l.id,l.item_id,r.id AS pr_id,r.doc_no,r.pr_date,r.status
    FROM purch.pr_lines l JOIN purch.purchase_requisitions r ON r.id=l.pr_id WHERE r.company_id=c
  ), arrivals AS (
    SELECT id,po_id,doc_no,time_in FROM purch.inward_gate_passes WHERE company_id=c
    UNION ALL SELECT DISTINCT NULL::bigint,po_id,NULL::text,NULL::timestamptz FROM purch.grns WHERE company_id=c AND igp_id IS NULL
  )
  SELECT concat('p:',r.id,':',pl.po_line_id,':',g.id,':',gl.id,':',v.id,':',p.id), coalesce(r.pr_date,po.po_date),
    vendor.name,i.name, jsonb_build_object(
      'pr',core.tracking_stage(r.pr_id,r.doc_no,r.status,r.pr_date),
      'po',core.tracking_stage(po.id,po.doc_no,po.status,po.po_date),
      'igp',core.tracking_stage(g.id,g.doc_no,CASE WHEN gr.id IS NULL THEN 'AWAITING_GRN' ELSE 'RECORDED' END,
        (g.time_in AT TIME ZONE 'Asia/Karachi')::date),
      'grn',core.tracking_stage(gr.id,gr.doc_no,gr.status,gr.grn_date),
      'qc',core.tracking_stage(sr.id,lot.lot_no,coalesce(disposition.decision,sr.status),coalesce(disposition.day,
        (sr.requested_at AT TIME ZONE 'Asia/Karachi')::date)),
      'invoice',core.tracking_stage(v.id,v.doc_no,v.status,v.invoice_date),
      'payment',core.tracking_stage(p.id,p.doc_no,p.status,p.payment_date)
    )
  FROM requests r FULL JOIN lines pl ON pl.pr_line_id=r.id
  LEFT JOIN purch.purchase_orders po ON po.id=pl.po_id
  LEFT JOIN master.vendors vendor ON vendor.id=po.vendor_id
  JOIN master.items i ON i.id=coalesce(pl.item_id,r.item_id)
  LEFT JOIN arrivals g ON g.po_id=po.id
  LEFT JOIN purch.grn_lines gl ON gl.po_line_id=pl.po_line_id AND EXISTS (
    SELECT FROM purch.grns x WHERE x.id=gl.grn_id AND x.igp_id IS NOT DISTINCT FROM g.id
  )
  LEFT JOIN purch.grns gr ON gr.id=gl.grn_id
  LEFT JOIN inv.lots lot ON lot.id=gl.lot_id
  LEFT JOIN LATERAL (
    SELECT x.id,x.requested_at,x.status FROM qc.sample_requests x
    WHERE x.lot_id=lot.id AND x.ref_doc_id=gr.id AND x.ref_doc_type='GRN'
    ORDER BY x.id DESC LIMIT 1
  ) sr ON true
  LEFT JOIN LATERAL (
    SELECT x.decision,(x.decided_at AT TIME ZONE 'Asia/Karachi')::date AS day
    FROM qc.dispositions x WHERE x.sample_request_id=sr.id ORDER BY x.id DESC LIMIT 1
  ) disposition ON true
  LEFT JOIN purch.vendor_invoice_lines vl ON vl.grn_line_id=gl.id
  LEFT JOIN purch.vendor_invoices v ON v.id=vl.invoice_id
  LEFT JOIN purch.payment_allocations a ON a.invoice_id=v.id
  LEFT JOIN purch.vendor_payments p ON p.id=a.payment_id
  WHERE coalesce(r.pr_date,po.po_date) BETWEEN starts AND ends;
$$;

CREATE FUNCTION core.sales_tracking(c BIGINT, starts DATE, ends DATE, outstanding BOOLEAN, finance BOOLEAN)
RETURNS TABLE(row_key TEXT, report_date DATE, party TEXT, item TEXT, stages JSONB, unbilled_qty TEXT)
LANGUAGE sql STABLE AS $$
  WITH quotes AS (SELECT * FROM sales.quotations WHERE company_id=c),
  orders AS (SELECT * FROM sales.sales_orders WHERE company_id=c)
  SELECT concat('s:',q.id,':',o.id,':',d.id,':',dl.id,':',inv.id,':',r.id),
    CASE WHEN outstanding THEN dispatch.day ELSE coalesce(q.quotation_date,o.order_date) END,
    customer.name,i.name,jsonb_build_object(
      'quotation',core.tracking_stage(q.id,q.doc_no,q.status,q.quotation_date),
      'so',core.tracking_stage(o.id,o.doc_no,o.status,o.order_date),
      'do',core.tracking_stage(d.id,d.doc_no,d.status,
        coalesce(dispatch.day,(coalesce(d.picked_at,d.created_at) AT TIME ZONE 'Asia/Karachi')::date)),
      'invoice',core.tracking_stage(inv.id,inv.doc_no,inv.status,inv.doc_date),
      'receipt',core.tracking_stage(r.id,r.doc_no,r.status,r.doc_date)),
    CASE WHEN d.status='DISPATCHED' THEN greatest(dl.qty-coalesce(billed.qty,0),0)::numeric(18,4)::text END
  FROM quotes q FULL JOIN orders o ON o.quotation_id=q.id
  JOIN master.customers customer ON customer.id=coalesce(o.customer_id,q.customer_id)
  LEFT JOIN sales.delivery_orders d ON d.order_id=o.id
  LEFT JOIN LATERAL (
    SELECT min(m.movement_date) AS day FROM inv.stock_movements m
    WHERE m.company_id=c AND m.ref_doc_type='DELIVERY_ORDER' AND m.ref_doc_id=d.id AND m.movement_type='DISPATCH'
  ) dispatch ON d.status='DISPATCHED'
  LEFT JOIN sales.delivery_lines dl ON dl.delivery_id=d.id
  LEFT JOIN sales.sales_order_lines sl ON sl.id=dl.order_line_id
  LEFT JOIN master.items i ON i.id=sl.item_id
  LEFT JOIN LATERAL (
    SELECT sum(l.qty) AS qty FROM fin.ar_invoice_lines l JOIN fin.ar_documents x ON x.id=l.document_id
    WHERE l.delivery_line_id=dl.id AND x.status='POSTED'
  ) billed ON d.status='DISPATCHED'
  LEFT JOIN fin.ar_invoice_lines il ON il.delivery_line_id=dl.id AND finance AND NOT outstanding
  LEFT JOIN fin.ar_documents inv ON inv.id=il.document_id
  LEFT JOIN fin.ar_allocations a ON a.invoice_id=inv.id
  LEFT JOIN fin.ar_documents r ON r.id=a.receipt_id
  WHERE CASE WHEN outstanding THEN d.status='DISPATCHED' AND dl.qty>coalesce(billed.qty,0)
    AND dispatch.day BETWEEN starts AND ends
  ELSE coalesce(q.quotation_date,o.order_date) BETWEEN starts AND ends END;
$$;

CREATE INDEX tracking_gate_po_idx ON purch.inward_gate_passes(po_id);
CREATE INDEX tracking_grn_po_line_idx ON purch.grn_lines(po_line_id,grn_id);
CREATE INDEX tracking_do_order_idx ON sales.delivery_orders(order_id);
CREATE INDEX tracking_vendor_invoice_grn_idx ON purch.vendor_invoice_lines(grn_line_id) WHERE grn_line_id IS NOT NULL;
