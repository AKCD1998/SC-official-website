BEGIN;

ALTER TABLE shopee_sales_ingest_jobs
  DROP CONSTRAINT shopee_sales_ingest_jobs_report_type_check,
  ADD CONSTRAINT shopee_sales_ingest_jobs_report_type_check CHECK (report_type IN (
    'business-insights', 'business-insights-products', 'catalog-gtin', 'orders', 'financial-statement',
    'seller-balance', 'income-transferred', 'income-pending', 'return-refund-cancel', 'etax-receipt-invoice'
  ));

CREATE TABLE shopee_catalog_gtin_captures (
  shop_code text NOT NULL CHECK (shop_code IN ('sc-drug-store', 'dr-morepen')),
  capture_date date NOT NULL,
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  source_filename text NOT NULL,
  observed_at timestamptz NOT NULL,
  source_row_count integer NOT NULL CHECK (source_row_count > 0),
  control jsonb NOT NULL,
  imported_by text NOT NULL,
  PRIMARY KEY (shop_code, capture_date)
);

CREATE TABLE shopee_catalog_gtin_versions (
  shop_code text NOT NULL,
  listing_id text NOT NULL CHECK (listing_id ~ '^[0-9]{1,30}$'),
  variation_id text NOT NULL CHECK (variation_id ~ '^[0-9]{1,30}$'),
  title text NOT NULL,
  variation_name text NOT NULL,
  seller_sku text,
  gtin text CHECK (gtin ~ '^([0-9]{8}|[0-9]{12,14})$'),
  valid_from date NOT NULL,
  valid_until date CHECK (valid_until > valid_from),
  source_sha256 text NOT NULL,
  source_row integer NOT NULL CHECK (source_row > 4),
  PRIMARY KEY (shop_code, listing_id, variation_id, valid_from),
  FOREIGN KEY (shop_code, valid_from)
    REFERENCES shopee_catalog_gtin_captures(shop_code, capture_date)
);

CREATE UNIQUE INDEX uq_shopee_gtin_version_open
  ON shopee_catalog_gtin_versions(shop_code, listing_id, variation_id) WHERE valid_until IS NULL;

COMMIT;
