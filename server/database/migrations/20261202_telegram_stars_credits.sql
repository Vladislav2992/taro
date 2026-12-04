BEGIN;

CREATE TABLE IF NOT EXISTS telegram_stars_orders (
  order_id UUID PRIMARY KEY,
  telegram_id TEXT NOT NULL REFERENCES telegram_users(telegram_id),
  request_key TEXT NOT NULL CHECK (btrim(request_key) <> ''),
  package_id TEXT NOT NULL CHECK (btrim(package_id) <> ''),
  credits INTEGER NOT NULL CHECK (credits > 0),
  remaining_credits INTEGER NOT NULL DEFAULT 0 CHECK (remaining_credits BETWEEN 0 AND credits),
  amount_xtr INTEGER NOT NULL CHECK (amount_xtr > 0),
  currency TEXT NOT NULL DEFAULT 'XTR' CHECK (currency = 'XTR'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'checkout_approved', 'paid', 'expired', 'refund_pending', 'refunded'
  )),
  invoice_url TEXT,
  pre_checkout_query_id TEXT UNIQUE CHECK (btrim(pre_checkout_query_id) <> ''),
  telegram_payment_charge_id TEXT CONSTRAINT telegram_stars_orders_charge_key UNIQUE
    CHECK (btrim(telegram_payment_charge_id) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > created_at),
  paid_at TIMESTAMPTZ CHECK (paid_at >= created_at),
  refunded_at TIMESTAMPTZ CHECK (refunded_at >= paid_at),
  UNIQUE (telegram_id, request_key),
  UNIQUE (telegram_id, order_id),
  CHECK ((status IN ('checkout_approved', 'paid', 'refund_pending', 'refunded')) = (pre_checkout_query_id IS NOT NULL)),
  CHECK ((status IN ('paid', 'refund_pending', 'refunded')) = (paid_at IS NOT NULL)),
  CHECK ((paid_at IS NOT NULL) = (telegram_payment_charge_id IS NOT NULL)),
  CHECK ((status = 'refunded') = (refunded_at IS NOT NULL)),
  CHECK (remaining_credits = 0 OR status IN ('paid', 'refund_pending'))
);

CREATE INDEX IF NOT EXISTS telegram_stars_orders_user_created_idx
  ON telegram_stars_orders (telegram_id, created_at DESC, order_id);
CREATE INDEX IF NOT EXISTS telegram_stars_orders_user_fifo_idx
  ON telegram_stars_orders (telegram_id, paid_at, order_id)
  WHERE status = 'paid' AND remaining_credits > 0;
CREATE INDEX IF NOT EXISTS telegram_stars_orders_user_reserved_idx
  ON telegram_stars_orders (telegram_id) WHERE status = 'refund_pending';

CREATE OR REPLACE FUNCTION telegram_stars_keep_order_terms() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.order_id, NEW.telegram_id, NEW.request_key, NEW.package_id, NEW.credits, NEW.amount_xtr, NEW.currency)
     IS DISTINCT FROM
     ROW(OLD.order_id, OLD.telegram_id, OLD.request_key, OLD.package_id, OLD.credits, OLD.amount_xtr, OLD.currency) THEN
    RAISE EXCEPTION 'Telegram Stars order terms are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS telegram_stars_order_terms_immutable ON telegram_stars_orders;
CREATE TRIGGER telegram_stars_order_terms_immutable
  BEFORE UPDATE OF order_id, telegram_id, request_key, package_id, credits, amount_xtr, currency
  ON telegram_stars_orders FOR EACH ROW EXECUTE FUNCTION telegram_stars_keep_order_terms();

ALTER TABLE telegram_credit_transactions
  ADD COLUMN IF NOT EXISTS stars_order_id UUID,
  ADD COLUMN IF NOT EXISTS compensation_skipped_at TIMESTAMPTZ,
  DROP CONSTRAINT IF EXISTS telegram_credit_transactions_operation_type_check,
  DROP CONSTRAINT IF EXISTS telegram_credit_transactions_stars_order_fk,
  DROP CONSTRAINT IF EXISTS telegram_credit_transactions_stars_operation_check,
  DROP CONSTRAINT IF EXISTS telegram_credit_transactions_compensation_check;

ALTER TABLE telegram_credit_transactions
  ADD CONSTRAINT telegram_credit_transactions_operation_type_check CHECK (operation_type IN (
    'initial_free_credit', 'referral_reward', 'free_credit_spend', 'generation_refund',
    'promo_code', 'reactivation_campaign', 'admin_adjustment', 'stars_purchase', 'stars_refund'
  )),
  ADD CONSTRAINT telegram_credit_transactions_stars_order_fk FOREIGN KEY (telegram_id, stars_order_id)
    REFERENCES telegram_stars_orders (telegram_id, order_id),
  ADD CONSTRAINT telegram_credit_transactions_stars_operation_check CHECK (
    (stars_order_id IS NULL AND operation_type NOT IN ('stars_purchase', 'stars_refund'))
    OR (stars_order_id IS NOT NULL AND (
      (operation_type = 'free_credit_spend' AND amount = -1 AND source_id IS NOT NULL)
      OR (operation_type = 'generation_refund' AND amount = 1 AND source_id IS NOT NULL)
      OR (operation_type = 'stars_purchase' AND amount > 0 AND source_id IS NOT NULL
        AND source_id = stars_order_id::text AND idempotency_key = 'stars:purchase:' || stars_order_id::text)
      OR (operation_type = 'stars_refund' AND amount < 0 AND source_id IS NOT NULL
        AND source_id = stars_order_id::text AND idempotency_key = 'stars:refund:' || stars_order_id::text)
    ))
  ),
  ADD CONSTRAINT telegram_credit_transactions_compensation_check CHECK (
    compensation_skipped_at IS NULL OR (operation_type = 'free_credit_spend' AND stars_order_id IS NOT NULL)
  );

CREATE INDEX IF NOT EXISTS telegram_credit_transactions_stars_order_idx
  ON telegram_credit_transactions (telegram_id, stars_order_id) WHERE stars_order_id IS NOT NULL;

COMMIT;
