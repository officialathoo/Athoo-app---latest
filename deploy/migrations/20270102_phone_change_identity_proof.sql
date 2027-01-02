BEGIN;
-- Extend existing purpose checks without invalidating historical challenges.
ALTER TABLE otps DROP CONSTRAINT IF EXISTS otps_purpose_check;
ALTER TABLE otps ADD CONSTRAINT otps_purpose_check
  CHECK (purpose IN ('login', 'registration', 'password_reset', 'account_deactivate', 'account_delete', 'account_phone_change'));
ALTER TABLE email_verification_challenges DROP CONSTRAINT IF EXISTS email_challenges_purpose_check;
ALTER TABLE email_verification_challenges ADD CONSTRAINT email_challenges_purpose_check
  CHECK (purpose IN ('verify_email', 'login', 'email_change', 'account_deactivate', 'account_delete', 'account_phone_change'));
ALTER TABLE phone_change_requests ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE phone_change_requests ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 3;
CREATE INDEX IF NOT EXISTS phone_change_requests_user_created_idx ON phone_change_requests(user_id, created_at DESC);
COMMIT;
