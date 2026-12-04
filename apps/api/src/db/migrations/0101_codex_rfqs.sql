CREATE TABLE purch.rfqs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  doc_no TEXT NOT NULL,
  pr_id BIGINT NOT NULL REFERENCES purch.purchase_requisitions(id),
  request_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN','WAIVER_PENDING','WAIVED','AWARDED')),
  waiver_reason TEXT CHECK (length(btrim(waiver_reason)) BETWEEN 3 AND 500),
  selected_offer_id BIGINT,
  po_id BIGINT UNIQUE REFERENCES purch.purchase_orders(id),
  UNIQUE(company_id,doc_no),
  CHECK ((status='AWARDED')=(selected_offer_id IS NOT NULL AND po_id IS NOT NULL)),
  CHECK ((selected_offer_id IS NULL)=(po_id IS NULL)),
  CHECK (status NOT IN ('WAIVER_PENDING','WAIVED') OR waiver_reason IS NOT NULL)
);

CREATE TABLE purch.rfq_lines (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  rfq_id BIGINT NOT NULL REFERENCES purch.rfqs(id),
  pr_line_id BIGINT NOT NULL REFERENCES purch.pr_lines(id),
  qty NUMERIC(18,4) NOT NULL CHECK (qty>0 AND qty<>'NaN'::numeric),
  UNIQUE(rfq_id,pr_line_id)
);

CREATE TABLE purch.rfq_offers (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  rfq_id BIGINT NOT NULL REFERENCES purch.rfqs(id),
  vendor_id BIGINT NOT NULL REFERENCES master.vendors(id),
  quote_no TEXT CHECK (length(btrim(quote_no)) BETWEEN 1 AND 100),
  quote_date DATE,
  currency TEXT CHECK (currency ~ '^[A-Z]{3}$'),
  delivery_date DATE,
  prices JSONB,
  UNIQUE(rfq_id,vendor_id),
  CHECK ((quote_no IS NULL AND quote_date IS NULL AND currency IS NULL AND prices IS NULL AND delivery_date IS NULL)
    OR (quote_no IS NOT NULL AND quote_date IS NOT NULL AND currency IS NOT NULL AND jsonb_typeof(prices)='object' AND prices IS NOT NULL)),
  CHECK (delivery_date IS NULL OR delivery_date >= quote_date)
);
ALTER TABLE purch.rfqs ADD FOREIGN KEY (selected_offer_id) REFERENCES purch.rfq_offers(id);
SELECT core.enable_audit('purch.rfqs');
SELECT core.enable_audit('purch.rfq_lines');
SELECT core.enable_audit('purch.rfq_offers');
SELECT core.enable_touch('purch.rfqs');
SELECT core.enable_touch('purch.rfq_lines');
SELECT core.enable_touch('purch.rfq_offers');
SELECT core.forbid_delete('purch.rfqs');
SELECT core.forbid_delete('purch.rfq_lines');
SELECT core.forbid_delete('purch.rfq_offers');
SELECT core.require_transition('purch.rfqs');

CREATE FUNCTION purch.guard_rfq_child() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r purch.rfqs%ROWTYPE;
BEGIN
  SELECT * INTO r FROM purch.rfqs WHERE id=NEW.rfq_id FOR UPDATE;
  IF r.company_id IS DISTINCT FROM NEW.company_id OR r.status NOT IN ('OPEN','WAIVED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: RFQ invitation or line is locked' USING ERRCODE='P0001';
  END IF;
  IF TG_TABLE_NAME='rfq_lines' THEN
    IF TG_OP='UPDATE' OR EXISTS (SELECT FROM purch.rfq_offers WHERE rfq_id=r.id) OR NOT EXISTS (
      SELECT FROM purch.pr_lines WHERE id=NEW.pr_line_id AND pr_id=r.pr_id AND company_id=r.company_id
    ) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: RFQ line must belong to its requisition and precede invitations' USING ERRCODE='P0001';
    END IF;
  ELSE
    IF (TG_OP='INSERT' AND NEW.quote_no IS NOT NULL) OR
      (TG_OP='UPDATE' AND (OLD.quote_no IS NOT NULL OR (NEW.rfq_id,NEW.vendor_id,NEW.company_id) IS DISTINCT FROM (OLD.rfq_id,OLD.vendor_id,OLD.company_id))) OR
      NOT EXISTS (SELECT FROM master.vendors WHERE id=NEW.vendor_id AND company_id=r.company_id) THEN
      RAISE EXCEPTION 'RECORD_LOCKED: record one offer per invited vendor' USING ERRCODE='P0001';
    END IF;
    IF NEW.quote_no IS NOT NULL AND (
      NEW.quote_date < r.request_date OR
      (SELECT count(*) FROM jsonb_object_keys(NEW.prices)) <> (SELECT count(*) FROM purch.rfq_lines WHERE rfq_id=r.id) OR
      EXISTS (SELECT FROM purch.rfq_lines l WHERE l.rfq_id=r.id AND
        (coalesce(NEW.prices->>l.pr_line_id::text,'') !~ '^\d{1,12}(\.\d{1,6})?$' OR coalesce(NEW.prices->>l.pr_line_id::text,'') !~ '[1-9]'))
    ) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: quote requires a positive price for each requested line' USING ERRCODE='P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_rfq_line BEFORE INSERT OR UPDATE ON purch.rfq_lines FOR EACH ROW EXECUTE FUNCTION purch.guard_rfq_child();
CREATE TRIGGER guard_rfq_offer BEFORE INSERT OR UPDATE ON purch.rfq_offers FOR EACH ROW EXECUTE FUNCTION purch.guard_rfq_child();

CREATE FUNCTION purch.rfq_min_value(p_company BIGINT) RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  SELECT (value->>'amount')::numeric FROM core.settings WHERE company_id=p_company AND key='purch.rfq.min_value'
$$;

CREATE FUNCTION purch.po_matches_rfq(p_po BIGINT, p_rfq BIGINT, p_offer BIGINT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT FROM purch.purchase_orders p JOIN purch.rfq_offers o ON o.id=p_offer AND o.rfq_id=p_rfq
    WHERE p.id=p_po AND o.quote_no IS NOT NULL AND p.company_id=o.company_id
      AND p.vendor_id=o.vendor_id AND p.currency=o.currency AND p.po_date>=o.quote_date
      AND p.delivery_date IS NOT DISTINCT FROM o.delivery_date
      AND (SELECT count(*) FROM purch.po_lines WHERE po_id=p.id)=(SELECT count(*) FROM purch.rfq_lines WHERE rfq_id=p_rfq)
      AND NOT EXISTS (SELECT FROM purch.rfq_lines r WHERE r.rfq_id=p_rfq AND NOT EXISTS (
        SELECT FROM purch.po_lines l WHERE l.po_id=p.id AND l.pr_line_id=r.pr_line_id
          AND l.qty=r.qty AND l.unit_price=(o.prices->>r.pr_line_id::text)::numeric
      ))
  )
$$;

CREATE FUNCTION purch.guard_rfq() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'OPEN' OR NOT EXISTS (SELECT FROM purch.purchase_requisitions q WHERE q.id=NEW.pr_id
      AND q.company_id=NEW.company_id AND q.status IN ('SUBMITTED','CONVERTED')) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: RFQ requires an approved requisition' USING ERRCODE='P0001';
    END IF;
  ELSE
    IF OLD.status='AWARDED' OR (NEW.pr_id,NEW.company_id,NEW.doc_no,NEW.request_date) IS DISTINCT FROM
      (OLD.pr_id,OLD.company_id,OLD.doc_no,OLD.request_date) OR
      (NEW.waiver_reason IS DISTINCT FROM OLD.waiver_reason AND NEW.status<>'WAIVER_PENDING') THEN
      RAISE EXCEPTION 'RECORD_LOCKED: RFQ record is locked' USING ERRCODE='P0001';
    END IF;
    IF NEW.status='WAIVED' AND NOT EXISTS (SELECT FROM core.approvals a
      WHERE a.company_id=NEW.company_id AND a.doc_table='purch.rfqs' AND a.doc_id=NEW.id::text AND a.doc_type='RFQ_WAIVER' AND a.status='APPROVED') THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: RFQ waiver requires approval' USING ERRCODE='P0001';
    END IF;
    IF NEW.status='AWARDED' AND NOT purch.po_matches_rfq(NEW.po_id,NEW.id,NEW.selected_offer_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: PO does not match its selected offer' USING ERRCODE='P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_rfq BEFORE INSERT OR UPDATE ON purch.rfqs FOR EACH ROW EXECUTE FUNCTION purch.guard_rfq();

CREATE FUNCTION purch.assert_po_rfq(p_company BIGINT, p_po BIGINT, p_value NUMERIC) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE r purch.rfqs%ROWTYPE;
BEGIN
  SELECT * INTO r FROM purch.rfqs WHERE po_id=p_po AND company_id=p_company;
  IF r.id IS NOT NULL AND NOT purch.po_matches_rfq(p_po,r.id,r.selected_offer_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: PO terms differ from its selected RFQ offer' USING ERRCODE='P0001';
  END IF;
  IF p_value > purch.rfq_min_value(p_company) AND (r.id IS NULL OR
    ((SELECT count(*) FROM purch.rfq_offers WHERE rfq_id=r.id AND quote_no IS NOT NULL)<3
      AND NOT EXISTS (SELECT FROM core.approvals WHERE company_id=p_company AND doc_table='purch.rfqs'
        AND doc_id=r.id::text AND doc_type='RFQ_WAIVER' AND status='APPROVED'))) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: three vendor quotes or an approved waiver are required for this PO' USING ERRCODE='P0001';
  END IF;
END;
$$;
CREATE FUNCTION purch.guard_po_rfq_submission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM purch.assert_po_rfq(NEW.company_id, NEW.id, round(NEW.total_amount*NEW.exchange_rate,2));
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_po_rfq_submission BEFORE UPDATE ON purch.purchase_orders FOR EACH ROW
  WHEN (OLD.status='DRAFT' AND NEW.status='PENDING_APPROVAL') EXECUTE FUNCTION purch.guard_po_rfq_submission();
