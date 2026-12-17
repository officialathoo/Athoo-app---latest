ALTER TABLE promotions ADD COLUMN IF NOT EXISTS max_discount_amount integer
  CHECK (max_discount_amount IS NULL OR max_discount_amount > 0);
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS customer_discount_amount integer NOT NULL DEFAULT 0 CHECK (customer_discount_amount >= 0),
  ADD COLUMN IF NOT EXISTS promo_min_booking_value integer,
  ADD COLUMN IF NOT EXISTS promo_max_discount_amount integer,
  ADD COLUMN IF NOT EXISTS provider_incentive_id text,
  ADD COLUMN IF NOT EXISTS commission_discount_amount integer NOT NULL DEFAULT 0
    CHECK (commission_discount_amount >= 0);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS commission_discount_amount integer NOT NULL DEFAULT 0
  CHECK (commission_discount_amount >= 0);

UPDATE bookings AS booking
SET customer_discount_amount = invoice.discount_amount
FROM invoices AS invoice
WHERE invoice.booking_id = booking.id AND invoice.discount_amount > 0
  AND booking.customer_discount_amount IS DISTINCT FROM invoice.discount_amount;

CREATE TABLE IF NOT EXISTS provider_commission_incentives (
  id text PRIMARY KEY,
  name text NOT NULL,
  is_active boolean NOT NULL DEFAULT false,
  audience text NOT NULL DEFAULT 'all' CHECK (audience IN ('all', 'selected')),
  provider_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
  discount_percent integer NOT NULL CHECK (discount_percent BETWEEN 1 AND 100),
  completed_jobs_required integer NOT NULL DEFAULT 0 CHECK (completed_jobs_required >= 0),
  minimum_job_value integer NOT NULL DEFAULT 0 CHECK (minimum_job_value >= 0),
  monthly_job_value_required integer NOT NULL DEFAULT 0 CHECK (monthly_job_value_required >= 0),
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CHECK (audience = 'all' OR cardinality(provider_ids) > 0)
);

CREATE INDEX IF NOT EXISTS bookings_provider_completed_month_idx
  ON bookings (provider_id, job_completed_at) WHERE status = 'completed';

CREATE TABLE IF NOT EXISTS broadcast_promotion_intents (
  broadcast_id text PRIMARY KEY REFERENCES broadcast_requests(id) ON DELETE CASCADE,
  promotion_id text NOT NULL,
  promo_code text NOT NULL,
  discount_type text NOT NULL,
  discount_value integer NOT NULL,
  min_booking_value integer,
  max_discount_amount integer
);

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS athoo_promo_subsidy integer NOT NULL DEFAULT 0
  CHECK (athoo_promo_subsidy >= 0);

CREATE TABLE IF NOT EXISTS booking_promo_reimbursements (
  booking_id text PRIMARY KEY REFERENCES bookings(id) ON DELETE RESTRICT,
  provider_id text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  amount integer NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'awaiting_receipt' CHECK (status IN ('awaiting_receipt', 'payable', 'settled')),
  available_at timestamp,
  payment_reference text UNIQUE,
  settled_by text REFERENCES users(id) ON DELETE SET NULL,
  settled_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  CHECK (status <> 'settled' OR (payment_reference IS NOT NULL AND settled_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS booking_promo_reimbursements_provider_idx
  ON booking_promo_reimbursements (provider_id, status);
CREATE INDEX IF NOT EXISTS booking_promo_reimbursements_queue_idx
  ON booking_promo_reimbursements (status, available_at DESC);

ALTER TABLE finance_ledger DROP CONSTRAINT IF EXISTS finance_ledger_entry_type_check;
ALTER TABLE finance_ledger ADD CONSTRAINT finance_ledger_entry_type_check
  CHECK (entry_type IN ('commission_received','provider_withdrawal','customer_refund','subscription_received','customer_promo_reimbursement'));
