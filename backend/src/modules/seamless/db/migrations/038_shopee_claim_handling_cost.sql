ALTER TABLE shopee_claim_events
  ADD COLUMN IF NOT EXISTS handling_cost_cents integer
    CHECK (handling_cost_cents BETWEEN 0 AND 999999999);
