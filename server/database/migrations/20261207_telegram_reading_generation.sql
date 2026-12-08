BEGIN;

ALTER TABLE telegram_readings
  ADD COLUMN IF NOT EXISTS generation_state TEXT,
  ADD COLUMN IF NOT EXISTS generation_owner UUID,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS failure_reason TEXT;

-- NULL is the legacy format, including writes from an older deployment.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'telegram_readings'::regclass AND conname = 'telegram_readings_generation_shape'
  ) THEN
    ALTER TABLE telegram_readings ADD CONSTRAINT telegram_readings_generation_shape CHECK (
      CASE generation_state
        WHEN 'processing' THEN generation_owner IS NOT NULL AND lease_expires_at IS NOT NULL
          AND interpretation IS NULL AND finalized_at IS NULL AND failure_reason IS NULL
        WHEN 'completed' THEN generation_owner IS NULL AND lease_expires_at IS NULL
          AND interpretation IS NOT NULL AND interpretation ~ '[^[:space:]]'
          AND finalized_at IS NOT NULL AND failure_reason IS NULL
        WHEN 'failed' THEN generation_owner IS NULL AND lease_expires_at IS NULL
          AND interpretation IS NULL AND finalized_at IS NOT NULL AND failure_reason IS NOT NULL
          AND failure_reason IN ('generation_failed', 'lease_expired', 'legacy_interrupted')
        ELSE generation_state IS NULL AND generation_owner IS NULL AND lease_expires_at IS NULL
          AND finalized_at IS NULL AND failure_reason IS NULL
      END
    );
  END IF;
END;
$$;

-- Retain the existing identity for legacy inserts. A processing row's initial
-- value is provisional. Assign its success order when it actually completes.
CREATE OR REPLACE FUNCTION telegram_reading_assign_completion_order() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.generation_state = 'processing' AND NEW.generation_state = 'completed' THEN
    NEW.completion_order := nextval(pg_get_serial_sequence(TG_RELID::regclass::text, 'completion_order')::regclass);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS telegram_reading_assign_completion_order ON telegram_readings;
CREATE TRIGGER telegram_reading_assign_completion_order
  BEFORE UPDATE OF generation_state ON telegram_readings
  FOR EACH ROW EXECUTE FUNCTION telegram_reading_assign_completion_order();

CREATE INDEX IF NOT EXISTS telegram_readings_processing_lease_idx
  ON telegram_readings (lease_expires_at, reading_id) WHERE generation_state = 'processing';

CREATE INDEX IF NOT EXISTS telegram_reading_credit_key_suffix_idx
  ON telegram_credit_transactions (right(lower(idempotency_key), 36))
  WHERE lower(idempotency_key) LIKE 'spend:%' OR lower(idempotency_key) LIKE 'refund:%';

CREATE INDEX IF NOT EXISTS telegram_reading_credit_source_idx
  ON telegram_credit_transactions (lower(source_id))
  WHERE operation_type IN ('free_credit_spend', 'generation_refund');

COMMIT;
