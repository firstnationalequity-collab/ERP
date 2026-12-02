-- Digital invoicing evidence is separate from the immutable AR document and journal.
ALTER TABLE master.products
  ADD COLUMN hs_code TEXT CHECK (hs_code ~ '^[0-9]{4}\.[0-9]{4}$'),
  ADD COLUMN fbr_uom TEXT CHECK (length(trim(fbr_uom)) BETWEEN 1 AND 100);

CREATE TABLE fin.fbr_submissions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  document_id BIGINT NOT NULL UNIQUE REFERENCES fin.ar_documents(id),
  mode TEXT NOT NULL CHECK (mode IN ('sandbox', 'production')),
  connector TEXT NOT NULL CHECK (connector IN ('MOCK', 'PRAL')),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'SUBMITTED', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  dispatched_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ DEFAULT now(),
  request JSONB,
  response JSONB,
  fbr_invoice_no TEXT,
  error TEXT,
  needs_reconciliation BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  CHECK ((status = 'SUBMITTED') = (fbr_invoice_no IS NOT NULL)),
  CHECK (status <> 'SUBMITTED' OR (request IS NOT NULL AND response IS NOT NULL AND dispatched_at IS NULL AND next_attempt_at IS NULL)),
  CHECK ((status = 'FAILED') = (error IS NOT NULL)),
  CHECK (NOT needs_reconciliation OR status = 'FAILED')
);
CREATE UNIQUE INDEX fbr_number_uq ON fin.fbr_submissions(company_id, mode, connector, fbr_invoice_no) WHERE fbr_invoice_no IS NOT NULL;
CREATE INDEX fbr_due_idx ON fin.fbr_submissions(mode, connector, next_attempt_at) WHERE status <> 'SUBMITTED';
SELECT core.enable_audit('fin.fbr_submissions');
SELECT core.enable_touch('fin.fbr_submissions');
SELECT core.require_transition('fin.fbr_submissions');
SELECT core.forbid_delete('fin.fbr_submissions');

CREATE FUNCTION fin.guard_fbr_submission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' OR NOT EXISTS (
      SELECT FROM fin.ar_documents d WHERE d.id = NEW.document_id AND d.company_id = NEW.company_id
        AND d.kind IN ('SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE') AND d.status = 'POSTED'
    ) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: FBR requires a posted invoice or credit note' USING ERRCODE = 'P0001';
    END IF;
  ELSIF OLD.status = 'SUBMITTED' OR (NEW.company_id, NEW.document_id, NEW.mode, NEW.connector)
      IS DISTINCT FROM (OLD.company_id, OLD.document_id, OLD.mode, OLD.connector) THEN
    RAISE EXCEPTION 'POSTED_IMMUTABLE: submitted FBR evidence and document identity are immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_fbr_submission BEFORE INSERT OR UPDATE ON fin.fbr_submissions
  FOR EACH ROW EXECUTE FUNCTION fin.guard_fbr_submission();

CREATE TABLE fin.ar_pdf_versions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  document_id BIGINT NOT NULL REFERENCES fin.ar_documents(id),
  attachment_id BIGINT NOT NULL UNIQUE REFERENCES core.attachments(id),
  version INTEGER NOT NULL CHECK (version > 0),
  status TEXT NOT NULL CHECK (status IN ('CURRENT', 'SUPERSEDED')),
  file_name TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  fbr_invoice_no TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  UNIQUE (document_id, version)
);
CREATE UNIQUE INDEX ar_pdf_current_uq ON fin.ar_pdf_versions(document_id) WHERE status = 'CURRENT';
SELECT core.enable_audit('fin.ar_pdf_versions');
SELECT core.enable_touch('fin.ar_pdf_versions');
SELECT core.require_transition('fin.ar_pdf_versions');
SELECT core.forbid_delete('fin.ar_pdf_versions');

CREATE FUNCTION fin.guard_ar_pdf_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status <> 'CURRENT' OR NEW.status <> 'SUPERSEDED'
       OR (to_jsonb(NEW) - ARRAY['status', 'updated_at', 'updated_by']) <>
          (to_jsonb(OLD) - ARRAY['status', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'POSTED_IMMUTABLE: PDF versions are append-only' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.status <> 'CURRENT'
     OR NEW.version <> 1 + coalesce((SELECT max(p.version) FROM fin.ar_pdf_versions p WHERE p.document_id = NEW.document_id), 0)
     OR NOT EXISTS (
    SELECT FROM core.attachments a JOIN fin.ar_documents d ON a.record_id = d.id::text
      WHERE a.id = NEW.attachment_id AND a.company_id = NEW.company_id AND d.company_id = NEW.company_id
        AND d.id = NEW.document_id AND d.status IN ('POSTED', 'REVERSED')
        AND d.kind IN ('SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE')
        AND a.record_table = 'fin.ar_documents' AND a.content_type = 'application/pdf'
        AND a.sha256 = NEW.sha256 AND a.file_name = NEW.file_name
  ) OR (NEW.fbr_invoice_no IS NOT NULL AND NOT EXISTS (
    SELECT FROM fin.fbr_submissions s WHERE s.document_id = NEW.document_id AND s.status = 'SUBMITTED'
      AND s.fbr_invoice_no = NEW.fbr_invoice_no
  )) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: PDF version must match its stored attachment and FBR evidence' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_ar_pdf_version BEFORE INSERT OR UPDATE ON fin.ar_pdf_versions
  FOR EACH ROW EXECUTE FUNCTION fin.guard_ar_pdf_version();

CREATE FUNCTION fin.require_ar_pdf_successor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'SUPERSEDED' AND NOT EXISTS (
    SELECT FROM fin.ar_pdf_versions p WHERE p.document_id = NEW.document_id AND p.version = NEW.version + 1
  ) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a superseded PDF requires its successor' USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER require_ar_pdf_successor AFTER UPDATE ON fin.ar_pdf_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fin.require_ar_pdf_successor();
