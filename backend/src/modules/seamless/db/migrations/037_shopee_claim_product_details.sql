ALTER TABLE shopee_claims
  ADD COLUMN IF NOT EXISTS customer_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS ordered_item jsonb,
  ADD COLUMN IF NOT EXISTS sent_item jsonb;
