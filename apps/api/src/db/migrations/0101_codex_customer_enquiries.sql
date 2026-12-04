CREATE TABLE sales.enquiries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  doc_no TEXT NOT NULL,
  customer_id BIGINT NOT NULL REFERENCES master.customers(id),
  item_id BIGINT NOT NULL REFERENCES master.items(id),
  uom_id BIGINT NOT NULL REFERENCES master.uoms(id),
  strength TEXT NOT NULL CHECK (length(btrim(strength)) BETWEEN 1 AND 100),
  pack TEXT NOT NULL CHECK (length(btrim(pack)) BETWEEN 1 AND 100),
  qty NUMERIC(18,4) NOT NULL CHECK (qty>0 AND qty<>'NaN'::numeric),
  status TEXT NOT NULL CHECK (status IN ('OPEN','CONVERTED','CANCELLED')),
  quotation_id BIGINT UNIQUE REFERENCES sales.quotations(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  UNIQUE(company_id,doc_no),
  CHECK ((status='CONVERTED')=(quotation_id IS NOT NULL))
);
SELECT core.enable_audit('sales.enquiries');
SELECT core.enable_touch('sales.enquiries');
SELECT core.forbid_delete('sales.enquiries');
SELECT core.require_transition('sales.enquiries');

CREATE FUNCTION sales.guard_enquiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' AND (NEW.status<>'OPEN' OR
    NOT EXISTS (SELECT FROM master.customers WHERE id=NEW.customer_id AND company_id=NEW.company_id) OR
    NOT EXISTS (SELECT FROM master.items WHERE id=NEW.item_id AND company_id=NEW.company_id AND type='FG') OR
    NOT EXISTS (SELECT FROM master.uoms WHERE id=NEW.uom_id AND company_id=NEW.company_id)
  ) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invalid enquiry references or initial status' USING ERRCODE='P0001';
  END IF;
  IF TG_OP='UPDATE' AND (OLD.status<>'OPEN' OR
    (NEW.company_id,NEW.doc_no,NEW.customer_id,NEW.item_id,NEW.uom_id,NEW.strength,NEW.pack,NEW.qty) IS DISTINCT FROM
    (OLD.company_id,OLD.doc_no,OLD.customer_id,OLD.item_id,OLD.uom_id,OLD.strength,OLD.pack,OLD.qty)
  ) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the enquiry record is immutable' USING ERRCODE='P0001';
  END IF;
  IF NEW.status='CONVERTED' AND (NOT EXISTS (
    SELECT FROM sales.quotations q JOIN sales.quotation_lines l ON l.quotation_id=q.id
    WHERE q.id=NEW.quotation_id AND q.company_id=NEW.company_id AND q.customer_id=NEW.customer_id
      AND q.status='DRAFT' AND l.item_id=NEW.item_id AND l.uom_id=NEW.uom_id AND l.qty=NEW.qty
  ) OR (SELECT count(*) FROM sales.quotation_lines WHERE quotation_id=NEW.quotation_id)<>1) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: quotation does not match enquiry' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_enquiry BEFORE INSERT OR UPDATE ON sales.enquiries FOR EACH ROW EXECUTE FUNCTION sales.guard_enquiry();
