BEGIN;

CREATE TABLE IF NOT EXISTS shopee_packing_references (
  shop_code text NOT NULL CHECK (shop_code = 'sc-drug-store'),
  source_sha256 text NOT NULL,
  order_number text NOT NULL,
  tracking_number text CHECK (tracking_number ~ '^[A-Z0-9][A-Z0-9-]{5,63}$'),
  PRIMARY KEY (shop_code, source_sha256, order_number),
  FOREIGN KEY (shop_code, source_sha256, order_number)
    REFERENCES shopee_sales_order_facts (shop_code, source_sha256, order_number)
);

CREATE TABLE IF NOT EXISTS shopee_packing_checks (
  shop_code text NOT NULL CHECK (shop_code = 'sc-drug-store'),
  order_number text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('pack', 'label_trial')),
  source_sha256 text NOT NULL,
  evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[a-f0-9]{64}$'),
  lines jsonb NOT NULL CHECK (
    jsonb_typeof(lines) = 'array'
    AND ((kind = 'label_trial' AND jsonb_array_length(lines) = 0)
      OR (kind = 'pack' AND jsonb_array_length(lines) > 0))
  ),
  checked_by text NOT NULL CHECK (length(checked_by) BETWEEN 1 AND 200),
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (shop_code, order_number, kind),
  FOREIGN KEY (shop_code, source_sha256, order_number)
    REFERENCES shopee_packing_references (shop_code, source_sha256, order_number)
);

COMMIT;
