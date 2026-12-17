ALTER TABLE users
  ADD COLUMN IF NOT EXISTS commission_outstanding_since timestamp,
  ADD COLUMN IF NOT EXISTS commission_reminder_stage integer NOT NULL DEFAULT 0;

-- Give existing balances a full warning period from rollout.
UPDATE users
SET commission_outstanding_since = now() AT TIME ZONE 'UTC'
WHERE pending_commission > 0 AND commission_outstanding_since IS NULL;

CREATE OR REPLACE FUNCTION track_provider_commission_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(NEW.pending_commission, 0) <= 0 THEN
    NEW.commission_outstanding_since := NULL;
    NEW.commission_reminder_stage := 0;
  ELSIF NEW.commission_outstanding_since IS NULL THEN
    NEW.commission_outstanding_since := now() AT TIME ZONE 'UTC';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS track_provider_commission_balance ON users;
CREATE TRIGGER track_provider_commission_balance
  BEFORE INSERT OR UPDATE OF pending_commission, role ON users
  FOR EACH ROW EXECUTE FUNCTION track_provider_commission_balance();

CREATE INDEX IF NOT EXISTS users_provider_commission_outstanding_idx
  ON users (commission_outstanding_since)
  WHERE role = 'provider' AND pending_commission > 0 AND is_deactivated = false
    AND account_status = 'active';
