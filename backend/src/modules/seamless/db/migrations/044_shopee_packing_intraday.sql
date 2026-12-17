BEGIN;

CREATE TABLE IF NOT EXISTS shopee_packing_intraday_sources (
  shop_code text NOT NULL CHECK (shop_code = 'sc-drug-store'),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
  source_filename text NOT NULL,
  observed_at timestamptz NOT NULL,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  loaded_by text NOT NULL,
  order_count integer NOT NULL CHECK (order_count >= 0),
  PRIMARY KEY (shop_code, source_sha256)
);

CREATE TABLE IF NOT EXISTS shopee_packing_intraday_orders (
  shop_code text NOT NULL,
  order_number text NOT NULL CHECK (order_number ~ '^[A-Z0-9]{8,40}$'),
  source_sha256 text NOT NULL,
  ordered_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL,
  eligible boolean NOT NULL,
  tracking_number text CHECK (tracking_number ~ '^[A-Z0-9][A-Z0-9-]{5,63}$'),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  PRIMARY KEY (shop_code, order_number),
  FOREIGN KEY (shop_code, source_sha256)
    REFERENCES shopee_packing_intraday_sources (shop_code, source_sha256)
);

CREATE INDEX IF NOT EXISTS shopee_packing_refs_tracking_idx
  ON shopee_packing_references (shop_code, tracking_number) WHERE tracking_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS shopee_packing_intraday_tracking_idx
  ON shopee_packing_intraday_orders (shop_code, tracking_number) WHERE tracking_number IS NOT NULL;

ALTER TABLE shopee_packing_checks ALTER COLUMN source_sha256 DROP NOT NULL;
ALTER TABLE shopee_packing_checks ADD COLUMN IF NOT EXISTS intraday_source_sha256 text;
ALTER TABLE shopee_packing_checks DROP CONSTRAINT IF EXISTS shopee_packing_check_source_required;
ALTER TABLE shopee_packing_checks ADD CONSTRAINT shopee_packing_check_source_required
  CHECK (num_nonnulls(source_sha256, intraday_source_sha256) = 1);
ALTER TABLE shopee_packing_checks DROP CONSTRAINT IF EXISTS shopee_packing_check_intraday_source_fk;
ALTER TABLE shopee_packing_checks ADD CONSTRAINT shopee_packing_check_intraday_source_fk
  FOREIGN KEY (shop_code, intraday_source_sha256)
  REFERENCES shopee_packing_intraday_sources (shop_code, source_sha256);

REVOKE ALL ON shopee_packing_intraday_sources, shopee_packing_intraday_orders FROM PUBLIC;

COMMIT;
