BEGIN;

ALTER TABLE telegram_readings ADD COLUMN IF NOT EXISTS recovery_retry_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS telegram_readings_recovery_queue_idx
  ON telegram_readings ((COALESCE(recovery_retry_at, lease_expires_at)), reading_id)
  WHERE generation_state = 'processing';

CREATE OR REPLACE FUNCTION telegram_reading_guard_generation_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.generation_state IS NOT NULL THEN
      RAISE EXCEPTION 'A managed reading cannot be deleted' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.generation_state IN ('completed', 'failed') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'A terminal reading cannot be modified' USING ERRCODE = '23514';
  END IF;
  IF OLD.generation_state = 'processing' AND (
    NEW.generation_state IS NULL
    OR NEW.telegram_id IS DISTINCT FROM OLD.telegram_id
    OR NEW.reading_id IS DISTINCT FROM OLD.reading_id
    OR (NEW.generation_state = 'processing' AND (
      NEW.generation_owner IS DISTINCT FROM OLD.generation_owner
      OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at
    ))
  ) THEN
    RAISE EXCEPTION 'An active reading cannot be reopened or reassigned' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS telegram_reading_guard_generation_transition ON telegram_readings;
CREATE TRIGGER telegram_reading_guard_generation_transition
  BEFORE UPDATE OR DELETE ON telegram_readings
  FOR EACH ROW EXECUTE FUNCTION telegram_reading_guard_generation_transition();

CREATE OR REPLACE FUNCTION telegram_reading_guard_credit_link() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  linked_state TEXT;
BEGIN
  IF OLD.operation_type NOT IN ('free_credit_spend', 'generation_refund') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  SELECT generation_state INTO linked_state
  FROM telegram_readings
  WHERE telegram_id = OLD.telegram_id AND generation_state IS NOT NULL
    AND reading_id IN (
      CASE WHEN OLD.source_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN OLD.source_id::uuid END,
      CASE WHEN right(OLD.idempotency_key, 36) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        THEN right(OLD.idempotency_key, 36)::uuid END
    )
  LIMIT 1;
  IF linked_state IS NOT NULL THEN
    IF TG_OP = 'DELETE' OR (
      to_jsonb(NEW) - 'compensation_skipped_at' IS DISTINCT FROM to_jsonb(OLD) - 'compensation_skipped_at'
    ) THEN
      RAISE EXCEPTION 'A linked reading journal entry cannot be changed' USING ERRCODE = '23514';
    END IF;
    IF NEW.compensation_skipped_at IS DISTINCT FROM OLD.compensation_skipped_at AND NOT (
      linked_state = 'failed' AND OLD.operation_type = 'free_credit_spend'
      AND OLD.compensation_skipped_at IS NULL AND NEW.compensation_skipped_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM telegram_stars_orders WHERE order_id = OLD.stars_order_id
        AND telegram_id = OLD.telegram_id AND status = 'refunded')
    ) THEN
      RAISE EXCEPTION 'Invalid compensation disposition change' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS telegram_reading_guard_credit_link ON telegram_credit_transactions;
CREATE TRIGGER telegram_reading_guard_credit_link
  BEFORE UPDATE OR DELETE ON telegram_credit_transactions
  FOR EACH ROW EXECUTE FUNCTION telegram_reading_guard_credit_link();

COMMIT;
