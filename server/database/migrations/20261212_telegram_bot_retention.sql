BEGIN;

-- A bot conversation can exist before Mini App registration and its initial credit.
CREATE TABLE IF NOT EXISTS telegram_bot_contacts (
  telegram_id text PRIMARY KEY,
  chat_id bigint NOT NULL,
  first_started_at timestamptz,
  last_started_at timestamptz,
  consent boolean NOT NULL DEFAULT false,
  consent_changed_at timestamptz,
  consent_update_id bigint,
  reachable boolean NOT NULL,
  reachability_changed_at timestamptz NOT NULL DEFAULT now(),
  reachability_version bigint NOT NULL DEFAULT 1,
  last_notification_at timestamptz,
  last_attempt_at timestamptz
);

CREATE INDEX IF NOT EXISTS telegram_bot_contacts_due
  ON telegram_bot_contacts (COALESCE(last_attempt_at, '-infinity'::timestamptz), telegram_id)
  WHERE consent AND reachable;

CREATE TABLE IF NOT EXISTS telegram_bot_updates (
  update_id bigint PRIMARY KEY,
  telegram_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  started boolean NOT NULL DEFAULT false,
  welcome_sent_at timestamptz,
  consent_event boolean,
  blocked boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS telegram_bot_notifications (
  id uuid PRIMARY KEY,
  telegram_id text NOT NULL REFERENCES telegram_bot_contacts,
  template_id text NOT NULL,
  category text NOT NULL,
  cycle integer NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved', 'dispatching', 'sent', 'failed', 'unknown', 'skipped')),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  sent_at timestamptz,
  clicked_at timestamptz,
  telegram_message_id bigint,
  error_code text
);

CREATE INDEX IF NOT EXISTS telegram_bot_notifications_history
  ON telegram_bot_notifications (telegram_id, cycle DESC, created_at DESC)
  WHERE status IN ('dispatching', 'sent', 'unknown');

CREATE TABLE IF NOT EXISTS telegram_bot_cron (
  singleton boolean PRIMARY KEY CHECK (singleton),
  last_run_day date NOT NULL,
  last_run_at timestamptz NOT NULL DEFAULT now(),
  retry_at timestamptz NOT NULL DEFAULT '-infinity'
);

-- Local analytics integration point. Dispatches interrupted by a crash have
-- an unknown transport outcome once their execution budget has elapsed.
CREATE OR REPLACE VIEW telegram_bot_analytics AS
SELECT e.name, u.telegram_id, e.occurred_at, NULL::uuid AS notification_id,
  NULL::text AS template_id, NULL::text AS category
FROM telegram_bot_updates u
CROSS JOIN LATERAL (VALUES
  ('bot_started', CASE WHEN u.started THEN u.received_at END),
  ('bot_welcome_sent', u.welcome_sent_at),
  ('bot_notifications_enabled', CASE WHEN u.consent_event THEN u.received_at END),
  ('bot_notifications_disabled', CASE WHEN NOT u.consent_event THEN u.received_at END),
  ('bot_blocked', CASE WHEN u.blocked THEN u.received_at END)
) AS e(name, occurred_at)
WHERE e.occurred_at IS NOT NULL
UNION ALL
SELECT e.name, n.telegram_id, e.occurred_at, n.id, n.template_id, n.category
FROM telegram_bot_notifications n
CROSS JOIN LATERAL (VALUES
  ('bot_notification_sent', n.sent_at),
  ('bot_notification_failed', CASE WHEN n.status IN ('failed', 'unknown') THEN n.finished_at
    WHEN n.status = 'dispatching' AND n.created_at <= now() - interval '1 minute' THEN n.created_at END),
  ('bot_notification_clicked', n.clicked_at),
  ('bot_blocked', CASE WHEN n.error_code = 'blocked' THEN n.finished_at END)
) AS e(name, occurred_at)
WHERE e.occurred_at IS NOT NULL;

COMMIT;
