BEGIN;

ALTER TABLE shopee_sales_ingest_jobs
  DROP CONSTRAINT shopee_sales_ingest_jobs_report_type_check,
  ADD CONSTRAINT shopee_sales_ingest_jobs_report_type_check CHECK (report_type IN (
    'business-insights', 'business-insights-products', 'orders', 'financial-statement',
    'seller-balance', 'income-transferred', 'income-pending', 'return-refund-cancel', 'etax-receipt-invoice'
  ));

ALTER TABLE shopee_official_document_sources
  DROP CONSTRAINT shopee_official_document_sources_source_sha256_key,
  DROP CONSTRAINT shopee_official_document_sources_report_type_check,
  ADD CONSTRAINT shopee_official_document_sources_report_type_check CHECK (report_type IN (
    'business-insights-products', 'financial-statement', 'seller-balance',
    'income-transferred', 'income-pending', 'return-refund-cancel', 'etax-receipt-invoice'
  ));
-- The product export has no store in its filename and two empty daily
-- workbooks can be byte-identical. This type is scoped to the verified shop.
CREATE UNIQUE INDEX uq_shopee_official_document_sources_non_product_sha256
  ON shopee_official_document_sources (source_sha256)
  WHERE report_type <> 'business-insights-products';

CREATE TABLE shopee_product_insights_facts (
  shop_code text NOT NULL,
  source_sha256 text NOT NULL,
  source_row integer NOT NULL CHECK (source_row >= 2),
  listing_id text NOT NULL CHECK (listing_id ~ '^[0-9]{1,30}$'),
  variation_id text CHECK (variation_id ~ '^[0-9]{1,30}$'),
  product_row jsonb NOT NULL CHECK (jsonb_typeof(product_row) = 'object'),
  PRIMARY KEY (shop_code, source_sha256, source_row),
  FOREIGN KEY (shop_code, source_sha256)
    REFERENCES shopee_official_document_sources(shop_code, source_sha256)
);
CREATE INDEX idx_shopee_product_insights_listing
  ON shopee_product_insights_facts (shop_code, listing_id, variation_id);

ALTER TABLE shopee_document_observations
  DROP CONSTRAINT shopee_document_observations_report_type_check,
  DROP CONSTRAINT shopee_document_observations_result_status_check,
  DROP CONSTRAINT shopee_document_observations_reason_code_check,
  DROP CONSTRAINT shopee_document_observations_status_reason_check,
  ADD CONSTRAINT shopee_document_observations_report_type_check
    CHECK (report_type IN ('etax-receipt-invoice', 'business-insights-products')),
  ADD CONSTRAINT shopee_document_observations_result_status_check
    CHECK (result_status IN ('no_file', 'unavailable', 'not_ready', 'downloaded')),
  ADD CONSTRAINT shopee_document_observations_reason_code_check
    CHECK (reason_code IN ('SHOPEE_ETAX_NO_DOCUMENT_FOR_DATE', 'SHOPEE_ETAX_DATE_OUTSIDE_AVAILABLE_WINDOW',
      'SHOPEE_ETAX_DOCUMENT_NOT_READY', 'SHOPEE_PRODUCT_INSIGHTS_DOWNLOADED')),
  ADD CONSTRAINT shopee_document_observations_status_reason_check CHECK (
    (report_type = 'etax-receipt-invoice' AND (
      (result_status = 'no_file' AND reason_code = 'SHOPEE_ETAX_NO_DOCUMENT_FOR_DATE') OR
      (result_status = 'unavailable' AND reason_code = 'SHOPEE_ETAX_DATE_OUTSIDE_AVAILABLE_WINDOW') OR
      (result_status = 'not_ready' AND reason_code = 'SHOPEE_ETAX_DOCUMENT_NOT_READY')
    )) OR
    (report_type = 'business-insights-products' AND result_status = 'downloaded'
      AND reason_code = 'SHOPEE_PRODUCT_INSIGHTS_DOWNLOADED')
  ),
  ADD CONSTRAINT shopee_document_observations_product_proof_check CHECK (
    report_type <> 'business-insights-products' OR COALESCE(
      (observed_at AT TIME ZONE 'Asia/Bangkok')::date > date_to
      AND jsonb_typeof(source_validation->'sourceSha256') = 'string'
      AND source_validation->>'sourceSha256' ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(source_validation->'sourceFilename') = 'string'
      AND source_validation->>'sourceFilename' ~* (
        '^parentskudetail[.]' || to_char(date_from, 'YYYYMMDD') || '_' ||
        to_char(date_to, 'YYYYMMDD') || '( ?[(][0-9]+[)])?[.]xlsx$'
      ), false)
  );

COMMENT ON TABLE shopee_document_observations IS
  'Append-only metadata for exact daily e-Tax observations and product-insights downloads.';

COMMIT;
