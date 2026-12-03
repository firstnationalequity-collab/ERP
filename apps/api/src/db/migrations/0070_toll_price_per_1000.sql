-- Owner 03-12-2026 (answer 1): a toll (contract) product is quoted per 1,000 units; the order line converts it to a
-- per-unit price (quotation price ÷ 1000) and the toll invoice bills dispatched qty × that order unit price (0068).
-- quotation_lines.price_per_1000 holds the quoted figure for toll lines; unit_price stays the per-unit price, so the
-- discount, MRP, below-cost and line-amount rules (0047, 0048) are unchanged. At most 3 decimals, so ÷ 1000 is exact
-- at the 6 decimals of a unit price (rule 10). Lines written before 0070 keep price_per_1000 NULL (per-unit quotes).

ALTER TABLE sales.quotation_lines ADD COLUMN price_per_1000 NUMERIC(18,6);
ALTER TABLE sales.quotation_lines ADD CONSTRAINT quotation_lines_price_per_1000_check CHECK (
  price_per_1000 IS NULL
  OR (price_per_1000 > 0 AND price_per_1000 = round(price_per_1000, 3) AND unit_price = price_per_1000 / 1000)
);

-- New and rewritten lines: a toll product is priced per 1,000, an own product per unit.
CREATE FUNCTION sales.guard_quotation_line_price_basis() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  is_toll BOOLEAN;
BEGIN
  SELECT p.customer_id IS NOT NULL INTO is_toll
    FROM master.products p WHERE p.item_id = NEW.item_id AND p.company_id = NEW.company_id;
  IF coalesce(is_toll, false) AND NEW.price_per_1000 IS NULL THEN
    RAISE EXCEPTION 'TOLL_PRICE_PER_1000_REQUIRED: a toll product is quoted per 1,000 units' USING ERRCODE = 'P0001';
  END IF;
  IF NOT coalesce(is_toll, false) AND NEW.price_per_1000 IS NOT NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: only toll products are quoted per 1,000 units' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
-- Named to fire after guard_quotation_lines and quality_agreement_on_line (triggers fire in name order).
CREATE TRIGGER zz_toll_price_basis_on_line BEFORE INSERT OR UPDATE OF item_id, unit_price, price_per_1000
  ON sales.quotation_lines FOR EACH ROW EXECUTE FUNCTION sales.guard_quotation_line_price_basis();

-- Order prices: as 0049, plus a toll line from a per-1,000 quotation line = that price ÷ 1000.
CREATE OR REPLACE FUNCTION sales.assert_order_prices(p_order BIGINT) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
  o       sales.sales_orders%ROWTYPE;
  ln      RECORD;
  ceiling NUMERIC;
BEGIN
  SELECT * INTO o FROM sales.sales_orders WHERE id = p_order;
  FOR ln IN SELECT * FROM sales.sales_order_lines WHERE order_id = p_order LOOP
    IF ln.price_source = 'QUOTATION' THEN
      IF NOT EXISTS (
        SELECT 1 FROM sales.quotation_lines ql JOIN sales.quotations q ON q.id = ql.quotation_id
         WHERE ql.id = ln.quotation_line_id AND q.id = o.quotation_id AND q.status = 'ACCEPTED'
           AND q.customer_id = o.customer_id AND q.currency = o.currency
           AND o.order_date BETWEEN q.quotation_date AND q.valid_until
           AND NOT EXISTS (SELECT 1 FROM sales.quotations n WHERE n.supersedes_id = q.id)
           AND ql.item_id = ln.item_id AND ql.uom_id = ln.uom_id AND ql.unit_price = ln.unit_price
           AND (ql.price_per_1000 IS NULL OR ln.unit_price = ql.price_per_1000 / 1000)) THEN
        RAISE EXCEPTION 'PRICE_MISMATCH: order % line % is not priced from a line of its ACCEPTED, valid quotation (toll: price per 1,000 ÷ 1000)', o.doc_no, ln.line_no
          USING ERRCODE = 'P0001';
      END IF;
    ELSE
      IF NOT EXISTS (
        SELECT 1 FROM master.price_list_lines pl JOIN master.price_lists p ON p.id = pl.price_list_id
         WHERE p.id = ln.price_list_id AND p.status = 'ACTIVE' AND p.is_active AND p.currency = o.currency
           AND (p.customer_id IS NULL OR p.customer_id = o.customer_id)
           AND o.order_date >= p.valid_from AND (p.valid_to IS NULL OR o.order_date <= p.valid_to)
           AND pl.is_active AND pl.item_id = ln.item_id AND pl.uom_id = ln.uom_id AND pl.unit_price = ln.unit_price) THEN
        RAISE EXCEPTION 'PRICE_MISMATCH: order % line % is not the price list price on %', o.doc_no, ln.line_no, o.order_date
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
    IF o.currency = 'PKR' THEN
      ceiling := master.mrp_ceiling(ln.item_id, ln.uom_id, o.order_date, o.order_date);
      IF ceiling IS NOT NULL AND ln.unit_price > ceiling THEN
        RAISE EXCEPTION 'PRICE_ABOVE_MRP: order % line % unit price % is above the MRP (% in this unit) on %',
          o.doc_no, ln.line_no, ln.unit_price, round(ceiling, 6), o.order_date USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END LOOP;
END;
$$;
