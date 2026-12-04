CREATE TABLE purch.import_records (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  doc_no TEXT NOT NULL,
  po_id BIGINT NOT NULL REFERENCES purch.purchase_orders(id),
  proforma_no TEXT NOT NULL CHECK (length(btrim(proforma_no)) BETWEEN 1 AND 100),
  proforma_date DATE NOT NULL,
  amount NUMERIC(18,2) NOT NULL CHECK (amount>0 AND amount<>'NaN'::numeric),
  bill_of_lading TEXT,
  vessel TEXT,
  etd DATE,
  eta DATE,
  arrived_on DATE,
  gd_no TEXT,
  filed_on DATE,
  customs_agent TEXT,
  cleared_on DATE,
  status TEXT NOT NULL CHECK (status IN ('PLANNED','IN_TRANSIT','ARRIVED','CUSTOMS_FILED','CLEARED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  UNIQUE(company_id,doc_no),
  UNIQUE(company_id,po_id,proforma_no),
  CHECK (eta IS NULL OR etd IS NULL OR eta>=etd),
  CHECK (arrived_on IS NULL OR etd IS NULL OR arrived_on>=etd),
  CHECK ((status IN ('ARRIVED','CUSTOMS_FILED','CLEARED'))=(arrived_on IS NOT NULL)),
  CHECK ((status IN ('CUSTOMS_FILED','CLEARED'))=(gd_no IS NOT NULL AND filed_on IS NOT NULL AND customs_agent IS NOT NULL)),
  CHECK ((status='CLEARED')=(cleared_on IS NOT NULL) AND (cleared_on IS NULL OR cleared_on>=filed_on)),
  CHECK (status='PLANNED' OR (bill_of_lading IS NOT NULL AND vessel IS NOT NULL AND etd IS NOT NULL AND eta IS NOT NULL))
);
SELECT core.enable_audit('purch.import_records');
SELECT core.enable_touch('purch.import_records');
SELECT core.forbid_delete('purch.import_records');
SELECT core.require_transition('purch.import_records');

CREATE FUNCTION purch.guard_import_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' AND (NEW.status<>'PLANNED' OR NOT EXISTS (
    SELECT FROM purch.purchase_orders p WHERE p.id=NEW.po_id AND p.company_id=NEW.company_id AND p.po_type='IMPORT'
  )) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an import record starts planned against an import PO' USING ERRCODE='P0001';
  END IF;
  IF TG_OP='UPDATE' AND (NEW.po_id,NEW.company_id,NEW.doc_no) IS DISTINCT FROM (OLD.po_id,OLD.company_id,OLD.doc_no) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: an import record cannot change its PO or document number' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_import_record BEFORE INSERT OR UPDATE ON purch.import_records
  FOR EACH ROW EXECUTE FUNCTION purch.guard_import_record();
