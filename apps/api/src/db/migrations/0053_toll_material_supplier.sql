-- 0053 · M6 · Who supplies each material of a toll product (owner correction 2026-12-01).
--   master.master_formula_lines.supplied_by: CUSTOMER (the toll customer's own lots) or ALBERT (Albert's lots, at their
--   normal value; listed for charging the customer, M8). Required on every line of a toll product's formula (product
--   with customer_id), set by the Production Manager while DRAFT and approved with the formula; never on an own
--   product's formula. Checked when the formula leaves DRAFT.
--   prod.production_order_materials copies it; a CUSTOMER line uses only that customer's lots, an ALBERT line (and
--   every line of an own product) only Albert's lots. One line never mixes the two.

ALTER TABLE master.master_formula_lines
  ADD COLUMN supplied_by TEXT CHECK (supplied_by IN ('CUSTOMER', 'ALBERT'));

CREATE FUNCTION master.guard_formula_suppliers() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  toll BOOLEAN;
  bad INTEGER;
BEGIN
  IF OLD.status = 'DRAFT' AND NEW.status IN ('PENDING_APPROVAL', 'APPROVED') THEN
    SELECT customer_id IS NOT NULL INTO toll FROM master.products WHERE id = NEW.product_id;
    SELECT min(line_no) INTO bad FROM master.master_formula_lines
     WHERE formula_id = NEW.id AND (CASE WHEN toll THEN supplied_by IS NULL ELSE supplied_by IS NOT NULL END);
    IF bad IS NOT NULL AND toll THEN
      RAISE EXCEPTION 'TOLL_SUPPLIER_REQUIRED: line % of a toll product''s formula must say who supplies it (CUSTOMER or ALBERT)', bad
        USING ERRCODE = 'P0001';
    ELSIF bad IS NOT NULL THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: line % names a supplier, but only a toll product''s lines do', bad USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_formula_suppliers BEFORE UPDATE OF status ON master.master_formulas
  FOR EACH ROW EXECUTE FUNCTION master.guard_formula_suppliers();

ALTER TABLE prod.production_order_materials
  ADD COLUMN supplied_by TEXT CHECK (supplied_by IN ('CUSTOMER', 'ALBERT'));

-- 0052's guard, now also requiring the copied supplier.
CREATE OR REPLACE FUNCTION prod.guard_production_order_materials() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  fl RECORD;
  r prod.production_order_materials;
BEGIN
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  SELECT status, formula_id, company_id INTO o FROM prod.production_orders WHERE id = r.order_id;
  IF o.status <> 'PLANNED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the batch is % and its materials are fixed', o.status USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.order_id <> NEW.order_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a material line keeps its batch' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT formula_id, item_id, is_api, is_filler, assay_basis, supplied_by INTO fl FROM master.master_formula_lines WHERE id = NEW.formula_line_id;
    IF fl.formula_id IS DISTINCT FROM o.formula_id OR NEW.company_id IS DISTINCT FROM o.company_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the material line is not from the batch''s formula' USING ERRCODE = 'P0001';
    END IF;
    IF (NEW.item_id, NEW.is_api, NEW.is_filler, NEW.assay_basis, NEW.supplied_by)
       IS DISTINCT FROM (fl.item_id, fl.is_api, fl.is_filler, fl.assay_basis, fl.supplied_by) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the material line must copy its formula line (item, API, filler, assay basis, supplier)' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM master.items i WHERE i.id = NEW.item_id AND i.base_uom_id = NEW.uom_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a material line is in the item''s base unit' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
