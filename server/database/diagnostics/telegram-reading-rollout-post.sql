BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

SELECT table_name, column_name, data_type, is_identity FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'telegram_readings'
  AND column_name IN ('completion_order', 'generation_state', 'generation_owner', 'lease_expires_at',
    'finalized_at', 'failure_reason', 'recovery_retry_at')
ORDER BY column_name;

SELECT t.tgname, t.tgenabled, pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t
WHERE t.tgrelid IN ('telegram_readings'::regclass, 'telegram_credit_transactions'::regclass)
  AND t.tgname IN ('telegram_reading_assign_completion_order', 'telegram_reading_guard_generation_transition',
    'telegram_reading_guard_credit_link')
ORDER BY t.tgname;

SELECT c.conname, c.convalidated
FROM pg_constraint c WHERE c.conrelid = 'telegram_readings'::regclass
  AND c.conname = 'telegram_readings_generation_shape';

SELECT indexrelid::regclass AS index_name, indisready, indisvalid
FROM pg_index
WHERE indexrelid IN (to_regclass('telegram_readings_processing_lease_idx'),
  to_regclass('telegram_readings_recovery_queue_idx'), to_regclass('telegram_readings_completion_order_uidx'));

SELECT generation_state, count(*) FROM telegram_readings GROUP BY generation_state ORDER BY generation_state;

-- For new managed reservations, exact canonical linkage and closure must agree.
SELECT r.reading_id, r.generation_state
FROM telegram_readings r
LEFT JOIN telegram_credit_transactions d
  ON d.idempotency_key = 'spend:' || r.telegram_id || ':' || r.reading_id::text
  AND d.telegram_id = r.telegram_id AND d.operation_type = 'free_credit_spend'
  AND d.amount = -1 AND d.source_id = r.reading_id::text
LEFT JOIN telegram_credit_transactions f
  ON f.idempotency_key = 'refund:' || r.telegram_id || ':' || r.reading_id::text
  AND f.telegram_id = r.telegram_id AND f.operation_type = 'generation_refund'
  AND f.amount = 1 AND f.source_id = r.reading_id::text
WHERE r.generation_state IN ('processing', 'failed')
  AND (d.id IS NULL
    OR (r.generation_state = 'processing' AND (f.id IS NOT NULL OR d.compensation_skipped_at IS NOT NULL))
    OR (r.generation_state = 'failed' AND ((f.id IS NULL) = (d.compensation_skipped_at IS NULL)
      OR (f.id IS NOT NULL AND f.stars_order_id IS DISTINCT FROM d.stars_order_id))));

COMMIT;
