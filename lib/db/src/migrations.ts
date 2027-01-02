/**
 * Authoritative latest database migration identifier.
 *
 * Keep this value in the shared database package so the API startup guard and
 * operational integrity tooling cannot drift independently.
 * Previous release: 20261218_recover_completed_invoices.sql
 * Earlier releases: 20260812_booking_bound_promotions.sql
 *                   20260805_refund_booking_public_id_contract.sql
 *                   20260802_phase19_security_flow_performance.sql
 */
export const LATEST_DATABASE_MIGRATION =
  "20270102_phone_change_identity_proof.sql" as const;
