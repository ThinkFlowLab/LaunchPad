-- #493: single-project work-conserving reserved review slots.
-- NULL is equivalent to 0 (no reserved review slots), keeping existing deployments unchanged.
ALTER TABLE policies
  ADD COLUMN IF NOT EXISTS review_reserved_slots integer
    CHECK (review_reserved_slots IS NULL OR (review_reserved_slots >= 0 AND review_reserved_slots < 32));
