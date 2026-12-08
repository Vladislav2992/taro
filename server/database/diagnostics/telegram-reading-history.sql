BEGIN TRANSACTION READ ONLY;

-- NULL and blank legacy interpretations need review. Blank text is retained.
SELECT reading_id, telegram_id, completion_order, created_at, interpretation IS NULL AS missing_text
FROM telegram_readings
WHERE interpretation IS NULL OR interpretation !~ '[^[:space:]]'
ORDER BY telegram_id, completion_order;

-- One row per ID and owner. Retain the journal's original spelling and
-- report mismatches between source_id and the scoped key independently.
WITH journal AS (
  SELECT credit.*,
    CASE operation_type
      WHEN 'free_credit_spend' THEN 'spend:' || telegram_id || ':'
      ELSE 'refund:' || telegram_id || ':'
    END AS expected_prefix
  FROM telegram_credit_transactions credit
  WHERE operation_type IN ('free_credit_spend', 'generation_refund')
), candidates AS (
  SELECT journal.*, right(idempotency_key, 36) AS key_suffix,
    '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' AS uuid_pattern
  FROM journal
), grouped AS (
  SELECT telegram_id,
    CASE
      WHEN key_suffix ~* uuid_pattern THEN lower(key_suffix)
      WHEN source_id ~* uuid_pattern THEN lower(source_id)
    END AS reading_uuid,
    count(*) FILTER (WHERE operation_type = 'free_credit_spend') AS debits,
    count(*) FILTER (WHERE operation_type = 'generation_refund') AS compensations,
    count(*) FILTER (WHERE compensation_skipped_at IS NOT NULL) AS skipped,
    count(*) FILTER (WHERE source_id IS NULL) AS null_sources,
    bool_or(key_suffix <> lower(key_suffix) OR COALESCE(source_id <> lower(source_id), false)) AS noncanonical,
    bool_or(key_suffix !~* uuid_pattern OR idempotency_key <> expected_prefix || key_suffix
      OR COALESCE(lower(source_id) <> lower(key_suffix), operation_type = 'generation_refund')) AS malformed,
    array_agg(idempotency_key ORDER BY id) AS keys,
    array_agg(amount ORDER BY id) AS amounts,
    array_agg(stars_order_id ORDER BY id) AS orders
  FROM candidates
  GROUP BY 1, 2
), evidence AS (
  SELECT grouped.*, count(*) OVER (PARTITION BY reading_uuid) AS journal_owners,
    reading.telegram_id AS saved_owner, reading.interpretation IS NOT NULL AS has_saved_text,
    CASE
      WHEN reading.telegram_id = grouped.telegram_id AND reading.interpretation IS NULL THEN 'legacy_row_without_text'
      WHEN reading.telegram_id = grouped.telegram_id THEN 'saved_result'
      WHEN compensations <> 0 AND skipped <> 0 THEN 'conflicting_compensation_evidence'
      WHEN compensations <> 0 THEN 'compensation_present'
      WHEN skipped <> 0 THEN 'compensation_skip_present'
      WHEN debits <> 0 THEN 'debit_without_closure_evidence'
      ELSE 'review'
    END AS evidence
  FROM grouped
  LEFT JOIN telegram_readings reading ON reading.reading_id::text = grouped.reading_uuid
)
SELECT *
FROM evidence
WHERE evidence <> 'saved_result' OR reading_uuid IS NULL OR journal_owners > 1
  OR debits <> 1 OR compensations > 1 OR skipped > 1 OR null_sources > 0 OR noncanonical OR malformed
ORDER BY reading_uuid, telegram_id;

-- A reading-shaped key occupied by another operation also blocks a safe replay.
SELECT id, telegram_id, operation_type, idempotency_key, source_id
FROM telegram_credit_transactions
WHERE operation_type NOT IN ('free_credit_spend', 'generation_refund')
  AND (lower(idempotency_key) LIKE 'spend:%' OR lower(idempotency_key) LIKE 'refund:%')
ORDER BY id;

-- A manually supplied identity value can put existing rows ahead of the sequence.
SELECT max(completion_order) AS max_saved_order,
  pg_get_serial_sequence('telegram_readings', 'completion_order') AS completion_sequence,
  pg_sequence_last_value(pg_get_serial_sequence('telegram_readings', 'completion_order')::regclass) AS identity_last_value
FROM telegram_readings;

COMMIT;
