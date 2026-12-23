BEGIN;
ALTER TABLE telegram_users ADD COLUMN IF NOT EXISTS locale text DEFAULT 'ru' CHECK (locale IN ('ru','pt-BR'));
ALTER TABLE telegram_readings ADD COLUMN IF NOT EXISTS locale text DEFAULT 'ru' CHECK (locale IN ('ru','pt-BR'));
ALTER TABLE telegram_bot_contacts ADD COLUMN IF NOT EXISTS locale text DEFAULT 'ru' CHECK (locale IN ('ru','pt-BR'));
ALTER TABLE telegram_bot_updates ADD COLUMN IF NOT EXISTS locale text NOT NULL DEFAULT 'ru';
ALTER TABLE telegram_bot_notifications ADD COLUMN IF NOT EXISTS locale text NOT NULL DEFAULT 'ru';

CREATE OR REPLACE VIEW telegram_bot_analytics AS
SELECT e.name, u.telegram_id, e.occurred_at, NULL::uuid AS notification_id,
  NULL::text AS template_id, NULL::text AS category, u.locale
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
SELECT e.name, n.telegram_id, e.occurred_at, n.id, n.template_id, n.category, n.locale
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
