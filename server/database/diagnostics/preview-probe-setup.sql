\set ON_ERROR_STOP on
DO $$
BEGIN
  IF current_database() !~ '^taro_preview_[a-z0-9_]+$' THEN
    RAISE EXCEPTION 'Expected a dedicated taro_preview_* database';
  END IF;
END
$$;

CREATE SCHEMA taro_preview_diagnostics;
ALTER ROLE taro_preview_probe SET search_path TO taro_preview_diagnostics;
SET search_path TO taro_preview_diagnostics;

\ir ../telegram-users.sql
\ir ../migrations/20261009_telegram_referrals_credits.sql
\ir ../migrations/20261202_telegram_stars_credits.sql
\ir ../migrations/20261202_telegram_stars_webhook_incidents.sql
\ir ../migrations/20261205_telegram_stars_refunds.sql
\ir ../migrations/20261207_telegram_reading_generation.sql
\ir ../migrations/20261207_telegram_reading_terminal_guard.sql
\ir ../migrations/20261207_telegram_reading_transition_and_recovery.sql

CREATE TABLE probe_control (
  singleton boolean PRIMARY KEY CHECK (singleton),
  run_id uuid
);
INSERT INTO probe_control (singleton) VALUES (true);

GRANT USAGE ON SCHEMA taro_preview_diagnostics TO taro_preview_probe;
GRANT SELECT, UPDATE ON probe_control TO taro_preview_probe;
GRANT SELECT, INSERT, UPDATE, TRUNCATE ON
  telegram_users, telegram_readings, telegram_credit_transactions, telegram_stars_orders, telegram_referrals,
  telegram_stars_refund_attempts, telegram_stars_reconciliation_incidents, telegram_stars_webhook_incidents
  TO taro_preview_probe;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA taro_preview_diagnostics TO taro_preview_probe;
