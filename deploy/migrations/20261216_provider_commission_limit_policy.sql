ALTER TABLE users
  ALTER COLUMN commission_limit DROP DEFAULT,
  ADD COLUMN IF NOT EXISTS commission_threshold_mask integer NOT NULL DEFAULT 0;

-- Preserve existing custom limits, including explicit overrides of the old default.
UPDATE users AS provider
SET commission_limit = NULL
WHERE provider.role = 'provider' AND provider.commission_limit = 5000
  AND NOT EXISTS (
    SELECT 1 FROM audit_log
    WHERE target = 'user' AND target_id = provider.id
      AND action IN ('provider_commission_limit_updated', 'user_commission_limit_updated')
  );
