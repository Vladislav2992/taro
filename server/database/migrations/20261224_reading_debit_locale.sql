-- Legacy generation commits the debit before a reading exists.
-- NULL on pre-localization debits represents the original Russian-only flow.
ALTER TABLE telegram_credit_transactions
  ADD COLUMN IF NOT EXISTS reading_locale text
  CHECK (reading_locale IS NULL OR (operation_type = 'free_credit_spend' AND reading_locale IN ('ru', 'pt-BR')));
