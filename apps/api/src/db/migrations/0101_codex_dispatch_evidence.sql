CREATE TABLE sales.dispatch_evidence (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  delivery_id BIGINT NOT NULL UNIQUE REFERENCES sales.delivery_orders(id),
  vehicle TEXT CHECK (vehicle IS NULL OR length(btrim(vehicle)) BETWEEN 1 AND 80),
  driver TEXT CHECK (driver IS NULL OR length(btrim(driver)) BETWEEN 1 AND 120),
  transporter TEXT CHECK (transporter IS NULL OR length(btrim(transporter)) BETWEEN 1 AND 120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  CHECK (num_nonnulls(vehicle,driver,transporter) IN (0,3))
);
SELECT core.enable_audit('sales.dispatch_evidence');
SELECT core.make_append_only('sales.dispatch_evidence');
CREATE FUNCTION sales.guard_dispatch_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(),'fg.gatepass.approve') OR NOT EXISTS (
    SELECT FROM sales.delivery_orders d WHERE d.id=NEW.delivery_id AND d.company_id=NEW.company_id
      AND (d.status='PICKED' AND NEW.vehicle IS NOT NULL OR d.status='DISPATCHED' AND NEW.vehicle IS NULL)
  ) THEN RAISE EXCEPTION 'INVALID_TRANSITION: dispatch evidence needs a picked or dispatched delivery' USING ERRCODE='P0001'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_dispatch_evidence BEFORE INSERT ON sales.dispatch_evidence
  FOR EACH ROW EXECUTE FUNCTION sales.guard_dispatch_evidence();
CREATE FUNCTION sales.require_dispatch_transport() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM sales.dispatch_evidence e WHERE e.delivery_id=NEW.id AND e.company_id=NEW.company_id
    AND e.vehicle IS NOT NULL AND e.created_at=now() AND e.created_by=core.current_user_id()) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: record vehicle, driver and transporter with the dispatch' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER require_dispatch_transport BEFORE UPDATE OF status ON sales.delivery_orders
  FOR EACH ROW WHEN (OLD.status<>'DISPATCHED' AND NEW.status='DISPATCHED') EXECUTE FUNCTION sales.require_dispatch_transport();
CREATE FUNCTION sales.require_completed_dispatch_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM sales.delivery_orders d WHERE d.id=NEW.delivery_id AND d.status='DISPATCHED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: transport evidence must commit with dispatch' USING ERRCODE='P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER completed_dispatch_evidence AFTER INSERT ON sales.dispatch_evidence
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sales.require_completed_dispatch_evidence();

CREATE FUNCTION sales.guard_proof_attachment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.content_type NOT IN ('application/pdf','image/png','image/jpeg') OR NOT EXISTS (
    SELECT FROM sales.dispatch_evidence e JOIN sales.delivery_orders d ON d.id=e.delivery_id
    WHERE e.id::text=NEW.record_id AND e.company_id=NEW.company_id AND d.status='DISPATCHED'
  ) THEN RAISE EXCEPTION 'VALIDATION_FAILED: attach proof of delivery as a PDF or image to a dispatched order' USING ERRCODE='P0001'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_proof_attachment BEFORE INSERT ON core.attachments
  FOR EACH ROW WHEN (NEW.record_table='sales.dispatch_evidence') EXECUTE FUNCTION sales.guard_proof_attachment();
