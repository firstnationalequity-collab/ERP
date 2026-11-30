-- 0051 · M5 task 5 · Quality-agreement block on contract (toll) products (build-plan M5; details agent defaults,
-- PENDING OWNER: docs/decisions.md 30-11-2026, docs/verification-list.md QA / Sales).
--   A contract product (master.products.customer_id set) is quoted or ordered only while its quality agreement is
--   signed: master.products.quality_agreement_signed_on (changed only with a QA countersign, 0008) is set and on or
--   before the document's date. Own products are not affected.
--     * a line written to a DRAFT quotation / order: signed on or before today (core.today());
--     * a quotation moving to PENDING_APPROVAL / APPROVED / SENT / ACCEPTED: signed on or before its quotation date;
--     * a sales order moving to CONFIRMED / ON_CREDIT_HOLD (confirm, release): signed on or before its order date.
--   LOST / CANCELLED / back to DRAFT are never blocked. The services check the same (QUALITY_AGREEMENT_REQUIRED).

CREATE FUNCTION sales.assert_quality_agreement(p_item BIGINT, p_on DATE) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
  p RECORD;
BEGIN
  SELECT pr.customer_id, pr.quality_agreement_signed_on AS signed_on, i.code INTO p
    FROM master.products pr JOIN master.items i ON i.id = pr.item_id
   WHERE pr.item_id = p_item;
  IF FOUND AND p.customer_id IS NOT NULL AND (p.signed_on IS NULL OR p.signed_on > p_on) THEN
    RAISE EXCEPTION 'QUALITY_AGREEMENT_REQUIRED: % is a contract product without a quality agreement signed on or before %', p.code, p_on
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;

-- Lines of a draft quotation / order.
CREATE FUNCTION sales.quality_agreement_on_line() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM sales.assert_quality_agreement(NEW.item_id, core.today());
  RETURN NEW;
END;
$$;
CREATE TRIGGER quality_agreement_on_line BEFORE INSERT OR UPDATE OF item_id ON sales.quotation_lines
  FOR EACH ROW EXECUTE FUNCTION sales.quality_agreement_on_line();
CREATE TRIGGER quality_agreement_on_line BEFORE INSERT OR UPDATE OF item_id ON sales.sales_order_lines
  FOR EACH ROW EXECUTE FUNCTION sales.quality_agreement_on_line();

-- Quotation status moves that commit the plant to supply.
CREATE FUNCTION sales.quality_agreement_on_quotation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ln RECORD;
BEGIN
  FOR ln IN SELECT DISTINCT item_id FROM sales.quotation_lines WHERE quotation_id = NEW.id LOOP
    PERFORM sales.assert_quality_agreement(ln.item_id, NEW.quotation_date);
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER quality_agreement_on_quotation BEFORE UPDATE OF status ON sales.quotations
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('PENDING_APPROVAL', 'APPROVED', 'SENT', 'ACCEPTED'))
  EXECUTE FUNCTION sales.quality_agreement_on_quotation();

-- Sales order confirm and credit-hold release.
CREATE FUNCTION sales.quality_agreement_on_order() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ln RECORD;
BEGIN
  FOR ln IN SELECT DISTINCT item_id FROM sales.sales_order_lines WHERE order_id = NEW.id LOOP
    PERFORM sales.assert_quality_agreement(ln.item_id, NEW.order_date);
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER quality_agreement_on_order BEFORE UPDATE OF status ON sales.sales_orders
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('CONFIRMED', 'ON_CREDIT_HOLD'))
  EXECUTE FUNCTION sales.quality_agreement_on_order();
