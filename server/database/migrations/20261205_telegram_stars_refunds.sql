BEGIN;

ALTER TABLE telegram_credit_transactions
  DROP CONSTRAINT IF EXISTS telegram_credit_transactions_amount_check,
  DROP CONSTRAINT IF EXISTS telegram_credit_transactions_stars_operation_check;

ALTER TABLE telegram_credit_transactions
  ADD CONSTRAINT telegram_credit_transactions_amount_check CHECK (amount <> 0 OR operation_type = 'stars_refund'),
  ADD CONSTRAINT telegram_credit_transactions_stars_operation_check CHECK (
    (stars_order_id IS NULL AND operation_type NOT IN ('stars_purchase', 'stars_refund'))
    OR (stars_order_id IS NOT NULL AND (
      (operation_type = 'free_credit_spend' AND amount = -1 AND source_id IS NOT NULL)
      OR (operation_type = 'generation_refund' AND amount = 1 AND source_id IS NOT NULL)
      OR (operation_type = 'stars_purchase' AND amount > 0
        AND source_id IS NOT NULL AND source_id = stars_order_id::text
        AND idempotency_key = 'stars:purchase:' || stars_order_id::text)
      OR (operation_type = 'stars_refund' AND amount <= 0
        AND source_id IS NOT NULL AND source_id = stars_order_id::text
        AND idempotency_key = 'stars:refund:' || stars_order_id::text)
    ))
  );

CREATE TABLE IF NOT EXISTS telegram_stars_refund_attempts (
  attempt_id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES telegram_stars_orders(order_id),
  operator_label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'dispatched', 'rejected', 'completed')),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS telegram_stars_one_active_refund
  ON telegram_stars_refund_attempts(order_id) WHERE status IN ('reserved', 'dispatched');

CREATE TABLE IF NOT EXISTS telegram_stars_reconciliation_incidents (
  fingerprint TEXT PRIMARY KEY,
  order_id UUID,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
