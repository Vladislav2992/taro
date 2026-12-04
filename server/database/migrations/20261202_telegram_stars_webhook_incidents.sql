BEGIN;

CREATE TABLE IF NOT EXISTS telegram_stars_webhook_incidents (
  update_id BIGINT PRIMARY KEY CHECK (update_id > 0),
  kind TEXT NOT NULL CHECK (kind IN ('successful_payment', 'refunded_payment')),
  reason TEXT NOT NULL,
  evidence JSONB NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
