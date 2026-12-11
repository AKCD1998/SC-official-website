ALTER TABLE shopee_claim_events
  ADD COLUMN IF NOT EXISTS review jsonb
    CHECK (review IS NULL OR (jsonb_typeof(review) = 'object' AND review ? 'operationKey'));

CREATE UNIQUE INDEX IF NOT EXISTS shopee_claim_events_review_operation_idx
  ON shopee_claim_events ((review->>'operationKey'))
  WHERE review IS NOT NULL;
