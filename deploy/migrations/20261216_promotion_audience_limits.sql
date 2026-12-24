ALTER TABLE promotions
  ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'both'
    CHECK (audience IN ('customer', 'provider', 'both')),
  ADD COLUMN IF NOT EXISTS one_use_per_user boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS bookings_promo_customer_active_idx
  ON bookings (promotion_id, customer_id)
  WHERE promotion_id IS NOT NULL AND promo_usage_released_at IS NULL;
