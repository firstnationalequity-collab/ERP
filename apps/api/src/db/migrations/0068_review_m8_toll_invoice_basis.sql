-- Review of Codex PR #5 (03-12-2026): a toll invoice line bills the dispatched quantity at the sales-order
-- unit price (the basis of the order amount and its credit exposure) plus the recorded Albert-supplied
-- material charges. The database now checks the toll line amount as it already checked own-product lines.
CREATE OR REPLACE FUNCTION fin.guard_ar_invoice_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  doc fin.ar_documents%ROWTYPE;
  origin RECORD;
  material_charges NUMERIC;
BEGIN
  SELECT * INTO doc FROM fin.ar_documents WHERE id=NEW.document_id FOR UPDATE;
  SELECT d.status, dl.qty, dl.base_qty, dl.owner_customer_id, so.customer_id, so.currency, so.exchange_rate, sl.item_id, sl.unit_price
    INTO origin FROM sales.delivery_lines dl JOIN sales.delivery_orders d ON d.id=dl.delivery_id
    JOIN sales.sales_order_lines sl ON sl.id=dl.order_line_id JOIN sales.sales_orders so ON so.id=d.order_id
    WHERE dl.id=NEW.delivery_line_id AND d.company_id=NEW.company_id FOR UPDATE OF dl;
  IF doc.company_id IS DISTINCT FROM NEW.company_id OR doc.status <> 'DRAFT'
     OR doc.kind NOT IN ('SALES_INVOICE','TOLL_INVOICE') OR origin.status IS DISTINCT FROM 'DISPATCHED'
     OR origin.customer_id IS DISTINCT FROM doc.customer_id
     OR (doc.kind='TOLL_INVOICE') <> (origin.owner_customer_id IS NOT NULL)
     OR (NEW.qty,NEW.base_qty,NEW.item_id,NEW.source_price,NEW.source_currency,NEW.exchange_rate)
        IS DISTINCT FROM (origin.qty,origin.base_qty,origin.item_id,origin.unit_price,origin.currency,origin.exchange_rate) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice lines must match a dispatched delivery of this customer' USING ERRCODE='P0001';
  END IF;
  SELECT coalesce(sum((m->>'charge')::numeric),0) INTO material_charges FROM jsonb_array_elements(NEW.toll_materials) m;
  IF NOT EXISTS (SELECT 1 FROM master.items i JOIN master.tax_codes t ON t.id=i.tax_code_id
    WHERE i.id=NEW.item_id AND i.company_id=NEW.company_id AND t.id=NEW.tax_code_id
      AND t.company_id=NEW.company_id AND t.kind='SALES_TAX' AND t.is_active AND t.rate=NEW.tax_rate)
    OR (doc.kind='SALES_INVOICE' AND (NEW.net<>round(NEW.qty*NEW.source_price*NEW.exchange_rate,2) OR material_charges<>0))
    OR (doc.kind='TOLL_INVOICE' AND NEW.net<>round(NEW.qty*NEW.source_price*NEW.exchange_rate,2)+material_charges) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice amounts must match the sales order and product tax code' USING ERRCODE='P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM fin.ar_invoice_lines l JOIN fin.ar_documents d ON d.id=l.document_id
      WHERE l.delivery_line_id=NEW.delivery_line_id AND d.status IN ('DRAFT','POSTED')) THEN
    RAISE EXCEPTION 'ALREADY_EXISTS: the delivery line is already on an invoice' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
