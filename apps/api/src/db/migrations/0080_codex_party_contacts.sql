CREATE TABLE master.party_contacts (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  customer_id BIGINT REFERENCES master.customers(id),
  vendor_id BIGINT REFERENCES master.vendors(id),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  designation TEXT CHECK (designation IS NULL OR length(btrim(designation)) BETWEEN 1 AND 100),
  phone TEXT CHECK (phone IS NULL OR length(btrim(phone)) BETWEEN 1 AND 40),
  email TEXT CHECK (email IS NULL OR length(btrim(email)) BETWEEN 3 AND 254),
  is_primary BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  CHECK (num_nonnulls(customer_id,vendor_id)=1)
);
CREATE INDEX party_contacts_customer ON master.party_contacts(company_id,customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX party_contacts_vendor ON master.party_contacts(company_id,vendor_id) WHERE vendor_id IS NOT NULL;
CREATE UNIQUE INDEX primary_customer_contact ON master.party_contacts(customer_id) WHERE customer_id IS NOT NULL AND is_primary;
CREATE UNIQUE INDEX primary_vendor_contact ON master.party_contacts(vendor_id) WHERE vendor_id IS NOT NULL AND is_primary;
SELECT core.enable_audit('master.party_contacts');
SELECT core.enable_touch('master.party_contacts');
SELECT core.forbid_delete('master.party_contacts');

CREATE FUNCTION master.guard_party_contact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND (NEW.company_id,NEW.customer_id,NEW.vendor_id) IS DISTINCT FROM (OLD.company_id,OLD.customer_id,OLD.vendor_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a contact cannot move to a different party' USING ERRCODE='P0001';
  END IF;
  IF NEW.customer_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM master.customers c WHERE c.id=NEW.customer_id AND c.company_id=NEW.company_id
  ) OR NEW.vendor_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM master.vendors v WHERE v.id=NEW.vendor_id AND v.company_id=NEW.company_id
  ) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: contact and party must belong to the same company' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_party_contact BEFORE INSERT OR UPDATE ON master.party_contacts
  FOR EACH ROW EXECUTE FUNCTION master.guard_party_contact();
