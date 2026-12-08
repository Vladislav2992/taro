BEGIN;

CREATE OR REPLACE FUNCTION telegram_reading_guard_generation_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.generation_state IN ('completed', 'failed')
    AND NEW.generation_state IS DISTINCT FROM OLD.generation_state THEN
    RAISE EXCEPTION 'A terminal reading cannot change generation state' USING ERRCODE = '23514';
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
  BEFORE UPDATE ON telegram_readings
  FOR EACH ROW EXECUTE FUNCTION telegram_reading_guard_generation_transition();

COMMIT;
