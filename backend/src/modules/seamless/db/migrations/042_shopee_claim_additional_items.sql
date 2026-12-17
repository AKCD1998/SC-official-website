ALTER TABLE shopee_claims
  ADD COLUMN IF NOT EXISTS additional_items jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(additional_items) = 'array');
