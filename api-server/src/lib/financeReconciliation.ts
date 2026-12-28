import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

export type ReconciliationWindow = { from: string; until: string };

export function parseReconciliationWindow(from: unknown, to: unknown): ReconciliationWindow | null {
  const day = (value: unknown) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(value + "T00:00:00.000Z");
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
  };
  const first = day(from), last = day(to);
  if (!first || !last || last < first || last.getTime() - first.getTime() > 30 * 86400000) return null;
  return { from: first.toISOString(), until: new Date(last.getTime() + 86400000).toISOString() };
}

// Compare source transactions created within a bounded UTC window. Do not
// return raw payment references, customer identifiers, receipts or bank data.
// Manual adjustments and orphaned historical ledger references are outside
// this check and require a separately reviewed accounting reconciliation.
export async function reconcileFinanceLedgerRange(window: ReconciliationWindow) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    await tx.execute(sql`SET LOCAL statement_timeout = '5000ms'`);
    const result = await tx.execute(sql`
      WITH sources AS (
        SELECT 'commission_payment' AS kind, id, status = 'approved' AS expected,
          'commission_received' AS entry_type, amount, provider_id, null::text AS customer_id, null::text AS booking_id, reference AS payment_reference, null::text AS subscriber
        FROM commission_payments WHERE created_at >= (${window.from}::timestamptz AT TIME ZONE 'UTC') AND created_at < (${window.until}::timestamptz AT TIME ZONE 'UTC')
        UNION ALL
        SELECT 'withdrawal_request', id, status = 'paid', 'provider_withdrawal', amount, provider_id, null, null, payment_reference, null
        FROM withdrawal_requests WHERE created_at >= (${window.from}::timestamptz AT TIME ZONE 'UTC') AND created_at < (${window.until}::timestamptz AT TIME ZONE 'UTC')
        UNION ALL
        SELECT 'refund_request', id, status = 'paid', 'customer_refund', amount_requested, provider_id, customer_id, booking_id, payment_reference, null
        FROM refund_requests WHERE created_at >= (${window.from}::timestamptz AT TIME ZONE 'UTC') AND created_at < (${window.until}::timestamptz AT TIME ZONE 'UTC')
        UNION ALL
        SELECT 'user_subscription', id, started_at IS NOT NULL AND amount > 0, 'subscription_received', amount, null, null, null, payment_reference, user_id
        FROM user_subscriptions WHERE created_at >= (${window.from}::timestamptz AT TIME ZONE 'UTC') AND created_at < (${window.until}::timestamptz AT TIME ZONE 'UTC')
      )
      SELECT s.kind, count(*)::int AS examined,
        count(*) FILTER (WHERE s.expected AND l.id IS NULL)::int AS missing,
        count(*) FILTER (WHERE NOT s.expected AND l.id IS NOT NULL)::int AS unexpected,
        count(*) FILTER (WHERE s.expected AND l.id IS NOT NULL AND (
          l.entry_type IS DISTINCT FROM s.entry_type OR l.amount IS DISTINCT FROM s.amount
          OR l.payment_reference IS DISTINCT FROM s.payment_reference
          OR l.booking_id IS DISTINCT FROM s.booking_id
          OR (s.subscriber IS NULL AND (l.provider_id IS DISTINCT FROM s.provider_id OR l.customer_id IS DISTINCT FROM s.customer_id))
          OR (s.subscriber IS NOT NULL AND (coalesce(l.provider_id, l.customer_id) IS DISTINCT FROM s.subscriber OR (l.provider_id IS NOT NULL AND l.customer_id IS NOT NULL)))
        ))::int AS mismatched
      FROM sources s LEFT JOIN finance_ledger l ON l.reference_type = s.kind AND l.reference_id = s.id
      GROUP BY s.kind ORDER BY s.kind
    `);
    return result.rows as { kind: string; examined: number; missing: number; unexpected: number; mismatched: number }[];
  });
}
