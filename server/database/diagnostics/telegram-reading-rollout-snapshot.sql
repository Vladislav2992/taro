BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

-- Use the same snapshot query immediately before and after DDL.
-- Hash one row at a time so saved interpretations are never printed.
WITH historical_rows AS (
  SELECT 'users' AS relation, telegram_id AS row_id, md5(to_jsonb(u)::text) AS fingerprint
    FROM telegram_users u
  UNION ALL
  SELECT 'readings', reading_id::text,
    md5((to_jsonb(r) - ARRAY['generation_state', 'generation_owner', 'lease_expires_at',
      'finalized_at', 'failure_reason', 'recovery_retry_at'])::text)
    FROM telegram_readings r
  UNION ALL
  SELECT 'credit_journal', id::text, md5(to_jsonb(c)::text) FROM telegram_credit_transactions c
  UNION ALL
  SELECT 'stars_orders', order_id::text, md5(to_jsonb(o)::text) FROM telegram_stars_orders o
  UNION ALL
  SELECT 'stars_refunds', attempt_id::text, md5(to_jsonb(f)::text) FROM telegram_stars_refund_attempts f
  UNION ALL
  SELECT 'referrals', referred_user_id, md5(to_jsonb(r)::text) FROM telegram_referrals r
)
SELECT relation, row_id, fingerprint FROM historical_rows ORDER BY relation, row_id;

-- A purchase/reservation cannot account for more credits than the user's wallet.
SELECT u.telegram_id
FROM telegram_users u
JOIN telegram_stars_orders s USING (telegram_id)
WHERE s.status IN ('paid', 'refund_pending')
GROUP BY u.telegram_id, u.free_readings_balance
HAVING SUM(s.remaining_credits) > u.free_readings_balance;

COMMIT;
