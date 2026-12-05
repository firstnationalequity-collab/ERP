ALTER TABLE inv.lots DROP CONSTRAINT lots_source_check;
ALTER TABLE inv.lots ADD CONSTRAINT lots_source_check CHECK (source IN ('GRN','PRODUCTION_OUTPUT','SALES_RETURN','OPENING'));
ALTER TABLE inv.lots ADD COLUMN opening_import_id BIGINT REFERENCES core.data_import_runs(id),
  ADD COLUMN legacy_evidence_id BIGINT REFERENCES core.attachments(id),
  ADD CONSTRAINT lot_opening_source CHECK ((source='OPENING')=(opening_import_id IS NOT NULL)
    AND (source='OPENING' OR legacy_evidence_id IS NULL));

ALTER TABLE inv.stock_movements DROP CONSTRAINT stock_movements_movement_type_check;
ALTER TABLE inv.stock_movements ADD CONSTRAINT stock_movements_movement_type_check CHECK (movement_type IN (
  'RECEIPT','ISSUE','ISSUE_RETURN','OUTPUT','DISPATCH','SALES_RETURN','TRANSFER_OUT','TRANSFER_IN',
  'ADJUSTMENT_IN','ADJUSTMENT_OUT','DESTROY','RETURN_TO_VENDOR','ROUNDING_SWEEP','VALUE_ADJUSTMENT','SAMPLE_ISSUE','OPENING_RECEIPT'));

CREATE OR REPLACE FUNCTION inv.is_inbound(movement_type TEXT) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT movement_type IN ('RECEIPT','ISSUE_RETURN','OUTPUT','SALES_RETURN','TRANSFER_IN','ADJUSTMENT_IN','OPENING_RECEIPT')
$$;

CREATE FUNCTION inv.opening_stock_signer(p_import BIGINT, required_key TEXT) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT s.user_id FROM core.e_signatures s JOIN core.data_import_runs r ON r.id=p_import
    WHERE s.record_table='core.data_import_runs' AND s.record_id=p_import::text
      AND s.company_id=r.company_id AND s.meaning='APPROVED' AND s.tx_id=txid_current()
      AND s.subject='opening-stock:'||r.sha256 AND s.user_id<>r.created_by AND core.user_holds_key(s.user_id, required_key)
    ORDER BY s.id LIMIT 1
$$;

CREATE FUNCTION inv.guard_opening_lot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  effective DATE;
  item_type TEXT;
  finance BIGINT;
  quality BIGINT;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.opening_import_id IS DISTINCT FROM OLD.opening_import_id OR NEW.legacy_evidence_id IS DISTINCT FROM OLD.legacy_evidence_id THEN
      RAISE EXCEPTION 'RECORD_LOCKED: opening lot provenance is immutable' USING ERRCODE='P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.source<>'OPENING' THEN RETURN NEW; END IF;
  effective := core.opening_document_date(NEW.opening_import_id, NEW.company_id, 'OPENING_STOCK');
  finance := inv.opening_stock_signer(NEW.opening_import_id,'fin.opening.import');
  IF finance IS NULL THEN
    RAISE EXCEPTION 'WITNESS_REQUIRED: opening stock requires independent Finance authorization' USING ERRCODE='P0001';
  END IF;
  SELECT i.type INTO item_type FROM master.items i WHERE i.id=NEW.item_id;
  IF NEW.status NOT IN ('QUARANTINE','APPROVED','HOLD','RELEASED')
    OR (NEW.status='APPROVED' AND item_type NOT IN ('RM','PM','API','EXCIPIENT'))
    OR (NEW.status='RELEASED' AND (item_type<>'FG' OR NEW.mfr_batch_no IS NULL))
    OR NEW.mfg_date > effective THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invalid legacy opening lot' USING ERRCODE='P0001';
  END IF;
  IF NEW.status IN ('APPROVED','RELEASED') AND (NEW.expiry_date IS NULL OR NEW.expiry_date<=core.today()
    OR NEW.retest_date<=core.today()) THEN
    RAISE EXCEPTION 'LOT_EXPIRED: opening approval or release needs current expiry and retest dates' USING ERRCODE='P0001';
  END IF;
  IF NEW.status<>'QUARANTINE' THEN
    quality := inv.opening_stock_signer(NEW.opening_import_id, CASE NEW.status WHEN 'APPROVED' THEN 'qc.lot.change_status'
      WHEN 'RELEASED' THEN 'qa.batch.release' ELSE 'qa.lot.hold' END);
    IF quality IS NULL OR quality=finance OR NOT EXISTS (SELECT 1 FROM core.attachments a
      WHERE a.id=NEW.legacy_evidence_id AND a.company_id=NEW.company_id AND a.record_table='core.companies'
        AND a.record_id=NEW.company_id::text AND a.content_type='application/pdf' AND a.voided_at IS NULL) THEN
      RAISE EXCEPTION 'WITNESS_REQUIRED: legacy disposition needs verified evidence and an independent QC or QA signature' USING ERRCODE='P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_opening_lot BEFORE INSERT OR UPDATE ON inv.lots
  FOR EACH ROW EXECUTE FUNCTION inv.guard_opening_lot();

CREATE FUNCTION inv.guard_opening_movement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE opening_run BIGINT;
BEGIN
  SELECT l.opening_import_id INTO opening_run FROM inv.lots l WHERE l.id=NEW.lot_id;
  IF NEW.movement_type='OPENING_RECEIPT' THEN
    IF NEW.ref_doc_type<>'OPENING_STOCK' OR NEW.ref_doc_id IS DISTINCT FROM NEW.lot_id OR NEW.reversal_of IS NOT NULL
      OR NEW.movement_date IS DISTINCT FROM core.opening_document_date(opening_run, NEW.company_id, 'OPENING_STOCK') THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: opening receipt belongs to the lot''s opening import' USING ERRCODE='P0001';
    END IF;
  ELSIF NEW.ref_doc_type='OPENING_STOCK' THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: only opening receipts belong to an opening stock import' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_opening_movement BEFORE INSERT ON inv.stock_movements
  FOR EACH ROW EXECUTE FUNCTION inv.guard_opening_movement();
CREATE UNIQUE INDEX opening_stock_movement_lot_uq ON inv.stock_movements(lot_id) WHERE movement_type='OPENING_RECEIPT';

CREATE FUNCTION inv.check_opening_stock_posted() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  receipt RECORD;
  inventory_account BIGINT;
  entry BIGINT;
BEGIN
  SELECT m.value,m.movement_date INTO receipt FROM inv.stock_movements m
    WHERE m.lot_id=NEW.id AND m.movement_type='OPENING_RECEIPT';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: opening lot needs its opening stock movement in the same transaction' USING ERRCODE='P0001';
  END IF;
  SELECT j.id INTO entry FROM fin.journal_entries j WHERE j.source_type='OPENING_STOCK' AND j.source_id=NEW.id
    AND j.company_id=NEW.company_id AND j.event='OPENING_STOCK' AND j.status='POSTED' AND j.entry_date=receipt.movement_date;
  IF receipt.value=0 THEN
    IF entry IS NOT NULL THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: zero-value opening stock posts no journal' USING ERRCODE='P0001';
    END IF;
    RETURN NULL;
  END IF;
  SELECT fin.inventory_account_of(NEW.company_id,i.category_id) INTO inventory_account FROM master.items i WHERE i.id=NEW.item_id;
  IF entry IS NULL OR (SELECT count(*) FROM fin.journal_lines l WHERE l.entry_id=entry)<>2
    OR NOT EXISTS (SELECT 1 FROM fin.journal_lines l WHERE l.entry_id=entry AND l.account_id=inventory_account AND l.debit=receipt.value)
    OR NOT EXISTS (SELECT 1 FROM fin.journal_lines l JOIN fin.posting_rules p ON p.account_id=l.account_id
      WHERE l.entry_id=entry AND l.credit=receipt.value AND p.company_id=NEW.company_id AND p.event='OPENING_STOCK'
        AND p.account_role='OPENING_BALANCE_EQUITY' AND p.is_active) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: opening stock posts inventory against opening equity in the same transaction' USING ERRCODE='P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_opening_stock_posted AFTER INSERT ON inv.lots DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.source='OPENING') EXECUTE FUNCTION inv.check_opening_stock_posted();

CREATE OR REPLACE FUNCTION inv.guard_lot() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  item RECORD;
  parent RECORD;
  on_hand NUMERIC(18,4);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.source = 'SALES_RETURN' THEN
      IF NEW.status <> 'HOLD' THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: a customer-return lot is created in HOLD' USING ERRCODE = 'P0001';
      END IF;
    ELSIF NEW.source <> 'OPENING' AND NEW.status <> inv.initial_lot_status(NEW.source, NEW.item_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: this lot is created in %', inv.initial_lot_status(NEW.source, NEW.item_id) USING ERRCODE = 'P0001';
    END IF;
    IF NEW.batch_closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a lot''s batch is closed by the batch close, not at creation' USING ERRCODE = 'P0001';
    END IF;
    SELECT company_id, status, type INTO item FROM master.items WHERE id = NEW.item_id;
    IF item.company_id IS DISTINCT FROM NEW.company_id OR item.status IS DISTINCT FROM 'ACTIVE' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a lot needs an ACTIVE item' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.source IN ('PRODUCTION_OUTPUT', 'SALES_RETURN') AND item.type <> 'FG' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: production output and customer returns are finished-goods lots' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.owner_type = 'CUSTOMER' AND NOT EXISTS (
      SELECT 1 FROM master.customers c
       WHERE c.id = NEW.owner_customer_id AND c.company_id = NEW.company_id AND c.status = 'ACTIVE' AND c.is_toll_customer
    ) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: customer-owned stock belongs to an ACTIVE toll customer' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.source = 'SALES_RETURN' THEN
      SELECT p.company_id, p.item_id, p.lot_no, p.source, p.owner_type, p.owner_customer_id, p.unit_cost INTO parent
        FROM inv.lots p WHERE p.id = NEW.parent_lot_id;
      IF parent.company_id IS DISTINCT FROM NEW.company_id OR parent.item_id IS DISTINCT FROM NEW.item_id
         OR parent.owner_type IS DISTINCT FROM NEW.owner_type OR parent.owner_customer_id IS DISTINCT FROM NEW.owner_customer_id THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: a return lot has its original lot''s item and owner' USING ERRCODE = 'P0001';
      END IF;
      IF parent.source = 'SALES_RETURN' THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: a return lot links to the original lot, not to another return lot' USING ERRCODE = 'P0001';
      END IF;
      IF NEW.unit_cost <> parent.unit_cost THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: a return lot carries its original lot''s unit cost (%)', parent.unit_cost USING ERRCODE = 'P0001';
      END IF;
      IF left(NEW.lot_no, length(parent.lot_no) + 2) <> parent.lot_no || '-R'
         OR substr(NEW.lot_no, length(parent.lot_no) + 3) !~ '^[1-9][0-9]*$' THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: a return lot is numbered %-R<n>', parent.lot_no USING ERRCODE = 'P0001';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id OR NEW.item_id IS DISTINCT FROM OLD.item_id
     OR NEW.lot_no IS DISTINCT FROM OLD.lot_no OR NEW.owner_type IS DISTINCT FROM OLD.owner_type
     OR NEW.owner_customer_id IS DISTINCT FROM OLD.owner_customer_id
     OR NEW.source IS DISTINCT FROM OLD.source OR NEW.parent_lot_id IS DISTINCT FROM OLD.parent_lot_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a lot''s item, number, owner, source and original lot never change' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.batch_closed_at IS NOT NULL AND NEW.batch_closed_at IS DISTINCT FROM OLD.batch_closed_at THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: lot %: its batch is closed; that never changes', NEW.lot_no USING ERRCODE = 'P0001';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'RELEASED' AND NOT EXISTS (SELECT 1 FROM master.items WHERE id = NEW.item_id AND type = 'FG') THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: only a finished-goods lot is RELEASED' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status IN ('DESTROYED', 'RETURNED') THEN
      SELECT COALESCE(sum(qty), 0) INTO on_hand FROM inv.stock_balances WHERE lot_id = NEW.id;
      IF on_hand <> 0 THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: lot % still holds %; move the stock out first', NEW.lot_no, on_hand
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
