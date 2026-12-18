-- Issue missing invoices from finalized booking amounts without touching balances,
-- payment status, commission totals, or invoices already issued.
WITH recoverable AS MATERIALIZED (
  SELECT b.*
  FROM bookings AS b
  WHERE b.status = 'completed'
    AND b.job_completed_at IS NOT NULL
    AND b.price >= 0
    AND COALESCE(b.visit_charge, 0) >= 0
    AND b.commission_amount >= 0
    AND b.provider_amount >= 0
    AND b.provider_amount::bigint + b.commission_amount = b.price::bigint + COALESCE(b.visit_charge, 0)
    AND b.customer_discount_amount BETWEEN 0 AND b.price::bigint + COALESCE(b.visit_charge, 0)
    AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.booking_id = b.id)
), numbered AS MATERIALIZED (
  SELECT recoverable.*, nextval('athoo_invoice_number_seq')::text AS sequence_number
  FROM recoverable
  ORDER BY job_completed_at, id
)
INSERT INTO invoices (
  id, invoice_number, booking_id, booking_public_id, customer_id, provider_id,
  customer_name, provider_name, service, address, location_city, location_area,
  location_country_code, scheduled_date, scheduled_time, rate_per_hour, duration_minutes,
  job_started_at, job_completed_at, subtotal, visit_charge, platform_fee,
  discount_amount, athoo_promo_subsidy, total_amount, commission_amount,
  commission_discount_amount, provider_amount, status
)
SELECT
  gen_random_uuid()::text,
  'ATH-' || lpad(sequence_number, greatest(6, length(sequence_number)), '0'),
  id, public_id, customer_id, provider_id, customer_name, provider_name,
  service, address, location_city, location_area, location_country_code, scheduled_date,
  scheduled_time, NULLIF(rate_per_hour, 0),
  CASE WHEN rate_per_hour > 0 AND job_completed_at >= job_started_at
       THEN greatest(1, ceil(extract(epoch FROM job_completed_at - job_started_at) / 60))::integer
  END,
  job_started_at, job_completed_at, price, COALESCE(visit_charge, 0), 0,
  customer_discount_amount, customer_discount_amount,
  (price::bigint + COALESCE(visit_charge, 0) - customer_discount_amount)::integer,
  commission_amount, commission_discount_amount, provider_amount,
  CASE WHEN payment_status IN ('paid', 'received') THEN 'paid' ELSE 'issued' END
FROM numbered;
