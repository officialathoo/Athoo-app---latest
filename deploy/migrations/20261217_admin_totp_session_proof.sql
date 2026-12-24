ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_totp_last_step integer;
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS admin_mfa_verified_at timestamp;
