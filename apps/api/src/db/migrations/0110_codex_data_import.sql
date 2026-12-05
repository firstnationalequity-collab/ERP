CREATE TABLE core.data_import_checks (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind TEXT NOT NULL CHECK (kind ~ '^[A-Z_]+$'),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 1 AND 500)
);
CREATE INDEX data_import_checks_company_created_idx ON core.data_import_checks(company_id, created_at DESC);
SELECT core.enable_audit('core.data_import_checks');
SELECT core.make_append_only('core.data_import_checks');

CREATE TABLE core.data_import_runs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  check_id BIGINT NOT NULL UNIQUE REFERENCES core.data_import_checks(id),
  kind TEXT NOT NULL CHECK (kind ~ '^[A-Z_]+$'),
  file_name TEXT NOT NULL CHECK (length(file_name) BETWEEN 1 AND 200),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 1 AND 500),
  UNIQUE (company_id, sha256)
);
SELECT core.enable_audit('core.data_import_runs');
SELECT core.make_append_only('core.data_import_runs');
