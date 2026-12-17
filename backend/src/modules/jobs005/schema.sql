BEGIN;
CREATE SCHEMA IF NOT EXISTS jobs005;
REVOKE ALL ON SCHEMA jobs005 FROM PUBLIC;
CREATE SEQUENCE IF NOT EXISTS jobs005.sheet_row START 2 AS integer;

CREATE TABLE IF NOT EXISTS jobs005.applications (
  id text PRIMARY KEY,
  receipt_key uuid NOT NULL UNIQUE,
  digest text NOT NULL,
  branch text NOT NULL CHECK (branch = '005'),
  source text NOT NULL CHECK (source IN ('form', 'quick_cv')),
  position text NOT NULL,
  form jsonb NOT NULL,
  cv_name text,
  cv bytea CHECK (octet_length(cv) <= 10485760),
  sheet_row integer NOT NULL UNIQUE DEFAULT nextval('jobs005.sheet_row'),
  received_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((cv_name IS NULL) = (cv IS NULL))
);

ALTER TABLE jobs005.applications ADD COLUMN IF NOT EXISTS photo bytea
  CHECK (octet_length(photo) <= 5242880);

CREATE TABLE IF NOT EXISTS jobs005.deliveries (
  id uuid PRIMARY KEY,
  application_id text NOT NULL REFERENCES jobs005.applications ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('line', 'gmail', 'sheets')),
  target text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'retry', 'sent', 'blocked', 'needs_review')),
  attempts integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(),
  first_attempt_at timestamptz,
  lease uuid,
  leased_until timestamptz,
  provider_ref text,
  reason text,
  UNIQUE (application_id, channel, target)
);
CREATE INDEX IF NOT EXISTS jobs005_delivery_due
  ON jobs005.deliveries (next_at) WHERE status IN ('pending', 'retry', 'sending');

CREATE TABLE IF NOT EXISTS jobs005.line_events (
  id text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS jobs005.line_contacts (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('user', 'group')),
  active boolean NOT NULL,
  event_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs005.admin_audit (
  operator text NOT NULL,
  action text NOT NULL,
  reference text NOT NULL,
  evidence text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS jobs005.manager_sessions (
  token_digest text PRIMARY KEY,
  operator text NOT NULL,
  credential_version text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs005_manager_session_expiry ON jobs005.manager_sessions (expires_at);
CREATE TABLE IF NOT EXISTS jobs005.manager_login_limits (
  bucket text PRIMARY KEY,
  window_end timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0)
);
CREATE INDEX IF NOT EXISTS jobs005_applications_received ON jobs005.applications (received_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS jobs005.hiring_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  positions text[] CHECK (positions <@ ARRAY['sales','pharm-full','pharm-part']::text[] AND array_position(positions, NULL) IS NULL),
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0)
);
INSERT INTO jobs005.hiring_settings (singleton) VALUES (true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS jobs005.manager_line_bindings (
  operator text PRIMARY KEY,
  subject_digest text NOT NULL UNIQUE,
  linked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS jobs005.manager_line_flows (
  state_digest text PRIMARY KEY,
  browser_digest text NOT NULL,
  nonce text NOT NULL,
  verifier text NOT NULL,
  operator text,
  session_digest text,
  application_id text,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs005_manager_line_flow_expiry ON jobs005.manager_line_flows (expires_at);
ALTER TABLE jobs005.manager_line_flows ADD COLUMN IF NOT EXISTS open_hiring boolean NOT NULL DEFAULT false;
COMMIT;
