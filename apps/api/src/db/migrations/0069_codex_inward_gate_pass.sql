CREATE TABLE purch.inward_gate_passes (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  doc_no TEXT NOT NULL,
  po_id BIGINT NOT NULL REFERENCES purch.purchase_orders(id),
  vendor_id BIGINT NOT NULL REFERENCES master.vendors(id),
  vehicle TEXT NOT NULL CHECK (length(btrim(vehicle)) BETWEEN 1 AND 80),
  driver TEXT NOT NULL CHECK (length(btrim(driver)) BETWEEN 1 AND 120),
  challan_no TEXT NOT NULL CHECK (length(btrim(challan_no)) BETWEEN 1 AND 60),
  packages INTEGER NOT NULL CHECK (packages > 0),
  time_in TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  UNIQUE (company_id,doc_no)
);
CREATE INDEX inward_gate_pass_time_idx ON purch.inward_gate_passes(company_id,time_in,id);
SELECT core.enable_audit('purch.inward_gate_passes');
SELECT core.make_append_only('purch.inward_gate_passes');

ALTER TABLE purch.grns ADD COLUMN igp_id BIGINT REFERENCES purch.inward_gate_passes(id);
CREATE UNIQUE INDEX grn_active_igp_idx ON purch.grns(igp_id)
  WHERE igp_id IS NOT NULL AND status IN ('DRAFT','POSTED');

CREATE FUNCTION purch.guard_inward_gate_pass() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(),'purch.igp.create') THEN
    RAISE EXCEPTION 'FORBIDDEN: inward gate pass creation requires the gate permission' USING ERRCODE='P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM purch.purchase_orders p WHERE p.id=NEW.po_id AND p.company_id=NEW.company_id
    AND p.vendor_id=NEW.vendor_id AND p.status IN ('APPROVED','PARTIALLY_RECEIVED')) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a gate pass needs an approved or partly received purchase order' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_inward_gate_pass BEFORE INSERT ON purch.inward_gate_passes
  FOR EACH ROW EXECUTE FUNCTION purch.guard_inward_gate_pass();

CREATE FUNCTION purch.guard_grn_gate_pass() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.igp_id IS DISTINCT FROM OLD.igp_id THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the GRN gate pass cannot be changed' USING ERRCODE='P0001';
  END IF;
  IF (TG_OP='INSERT' OR NEW.igp_id IS NOT NULL) AND NOT EXISTS (
    SELECT 1 FROM purch.inward_gate_passes g WHERE g.id=NEW.igp_id AND g.company_id=NEW.company_id
      AND g.po_id=NEW.po_id AND g.vendor_id=NEW.vendor_id
  ) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the GRN requires a gate pass for the same purchase order and vendor' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_grn_gate_pass BEFORE INSERT OR UPDATE ON purch.grns
  FOR EACH ROW EXECUTE FUNCTION purch.guard_grn_gate_pass();

CREATE FUNCTION core.management_dashboard(c BIGINT,u BIGINT,d DATE,p TEXT[],starts DATE,ends DATE,gate_hours INTEGER)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT core.management_dashboard(c,u,d,p,starts,ends)
    || CASE WHEN 'gatePasses'=ANY(p) THEN jsonb_build_object('overdueGatePasses',(
      SELECT count(*) FROM purch.inward_gate_passes g
      WHERE g.company_id=c AND g.time_in <= now()-make_interval(hours=>gate_hours)
        AND NOT EXISTS (SELECT 1 FROM purch.grns r WHERE r.igp_id=g.id AND r.status IN ('DRAFT','POSTED'))
    )) ELSE '{}'::jsonb END;
$$;
