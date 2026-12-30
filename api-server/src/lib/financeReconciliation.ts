import { db } from "@workspace/db";
import { sql, type SQL } from "drizzle-orm";
import { projectCashMovements, type CashMovementTotal } from "../domain/cashProjection.ts";

export type ReconciliationWindow = { from: string; until: string };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type SourceRow = { kind: string; examined: number; missing: number; unexpected: number; mismatched: number };
type LedgerRow = { kind: string; examined: number; orphaned: number; unexpected: number; mismatched: number; standalone: number; missingAudit: number };

export function parseReconciliationWindow(from: unknown, to: unknown): ReconciliationWindow | null {
  const day = (value: unknown) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(value + "T00:00:00.000Z");
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value && date.getUTCFullYear() >= 2000 && date.getUTCFullYear() <= 9998 ? date : null;
  };
  const first = day(from), last = day(to);
  if (!first || !last || last < first || last.getTime() - first.getTime() > 30 * 86400000) return null;
  return { from: first.toISOString(), until: new Date(last.getTime() + 86400000).toISOString() };
}
const inWindow = (column: SQL, w: ReconciliationWindow) => sql`${column} >= (${w.from}::timestamptz AT TIME ZONE 'UTC') AND ${column} < (${w.until}::timestamptz AT TIME ZONE 'UTC')`;

// Same authoritative source mapping used in both directions. A ledger-date
// check uses indexed source IDs, including sources created outside the window.
function sourceRows(filter: (kind: string, id: SQL, created: SQL) => SQL): SQL {
  return sql`
    SELECT 'commission_payment' AS kind, cp.id, cp.status = 'approved' AS expected,
      'commission_received' AS entry_type, cp.amount, cp.provider_id, null::text AS customer_id, null::text AS booking_id, cp.reference AS payment_reference, null::text AS subscriber
    FROM commission_payments cp WHERE ${filter("commission_payment",sql`cp.id`,sql`cp.created_at`)}
    UNION ALL
    SELECT 'withdrawal_request', wr.id, wr.status = 'paid', 'provider_withdrawal', wr.amount, wr.provider_id, null, null, wr.payment_reference, null
    FROM withdrawal_requests wr WHERE ${filter("withdrawal_request",sql`wr.id`,sql`wr.created_at`)}
    UNION ALL
    SELECT 'refund_request', rr.id, rr.status = 'paid', 'customer_refund', rr.amount_requested, rr.provider_id, rr.customer_id, rr.booking_id, rr.payment_reference, null
    FROM refund_requests rr WHERE ${filter("refund_request",sql`rr.id`,sql`rr.created_at`)}
    UNION ALL
    SELECT 'user_subscription', us.id, us.started_at IS NOT NULL AND us.amount > 0, 'subscription_received', us.amount, null, null, null, us.payment_reference, us.user_id
    FROM user_subscriptions us WHERE ${filter("user_subscription",sql`us.id`,sql`us.created_at`)}
    UNION ALL
    SELECT 'booking_promo_reimbursement', pr.booking_id, pr.status = 'settled', 'customer_promo_reimbursement', pr.amount, pr.provider_id, null, pr.booking_id, pr.payment_reference, null
    FROM booking_promo_reimbursements pr WHERE ${filter("booking_promo_reimbursement",sql`pr.booking_id`,sql`pr.created_at`)}
  `;
}
const different = sql`(
  l.entry_type IS DISTINCT FROM s.entry_type OR l.amount IS DISTINCT FROM s.amount
  OR l.payment_reference IS DISTINCT FROM s.payment_reference
  OR l.booking_id IS DISTINCT FROM s.booking_id
  OR (s.subscriber IS NULL AND (l.provider_id IS DISTINCT FROM s.provider_id OR l.customer_id IS DISTINCT FROM s.customer_id))
  OR (s.subscriber IS NOT NULL AND (coalesce(l.provider_id, l.customer_id) IS DISTINCT FROM s.subscriber OR (l.provider_id IS NOT NULL AND l.customer_id IS NOT NULL)))
)`;

async function compareSources(tx: Tx, window: ReconciliationWindow): Promise<SourceRow[]> {
  const result = await tx.execute(sql`
    WITH sources AS (${sourceRows((_kind,_id,created)=>inWindow(created,window))})
    SELECT s.kind, count(*)::int AS examined,
      count(*) FILTER (WHERE s.expected AND l.id IS NULL)::int AS missing,
      count(*) FILTER (WHERE NOT s.expected AND l.id IS NOT NULL)::int AS unexpected,
      count(*) FILTER (WHERE s.expected AND l.id IS NOT NULL AND ${different})::int AS mismatched
    FROM sources s LEFT JOIN finance_ledger l ON l.reference_type = s.kind AND l.reference_id = s.id
    GROUP BY s.kind ORDER BY s.kind
  `);
  return result.rows as SourceRow[];
}

async function compareLedger(tx: Tx, window: ReconciliationWindow): Promise<LedgerRow[]> {
  const result = await tx.execute(sql`
    WITH compared AS (
      SELECT CASE WHEN l.reference_type IN ('commission_payment','withdrawal_request','refund_request','user_subscription','booking_promo_reimbursement','manual_commission_payment')
          THEN l.reference_type ELSE 'unknown_reference' END AS kind,
        l.reference_type = 'manual_commission_payment' AS standalone,
        s.id IS NULL AND l.reference_type <> 'manual_commission_payment' AS orphaned,
        s.id IS NOT NULL AND NOT s.expected AS unexpected,
        (s.id IS NOT NULL AND s.expected AND ${different}) OR
          (l.reference_type = 'manual_commission_payment' AND l.entry_type <> 'commission_received') AS mismatched,
        l.reference_type = 'manual_commission_payment' AND NOT EXISTS (
          SELECT 1 FROM audit_log a WHERE a.target = 'user' AND a.target_id = l.provider_id
            AND a.action = 'provider_commission_payment_recorded' AND a.details->>'referenceId' = l.reference_id
        ) AS missing_audit
      FROM finance_ledger l
      LEFT JOIN LATERAL (${sourceRows((kind,id)=>sql`l.reference_type = ${kind} AND ${id} = l.reference_id`)}) s ON true
      WHERE ${inWindow(sql`l.occurred_at`,window)}
    )
    SELECT kind, count(*)::int AS examined,
      count(*) FILTER (WHERE orphaned)::int AS orphaned,
      count(*) FILTER (WHERE unexpected)::int AS unexpected,
      count(*) FILTER (WHERE mismatched)::int AS mismatched,
      count(*) FILTER (WHERE standalone)::int AS standalone,
      count(*) FILTER (WHERE missing_audit)::int AS "missingAudit"
    FROM compared GROUP BY kind ORDER BY kind
  `);
  return result.rows as LedgerRow[];
}

async function readOnly<T>(read: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    await tx.execute(sql`SET LOCAL statement_timeout = '5000ms'`);
    return read(tx);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

// Retain the existing source-created-at contract for callers.
export function reconcileFinanceLedgerRange(window: ReconciliationWindow) {
  return readOnly(tx=>compareSources(tx,window));
}

export function reconcileFinanceLedgerReport(window: ReconciliationWindow) {
  return readOnly(async tx => {
    const rows = await compareSources(tx,window);
    const ledgerRows = await compareLedger(tx,window);
    const groups = await tx.execute(sql`
      SELECT entry_type AS "entryType", coalesce(sum(amount),0)::text AS amount, count(*)::int AS entries
      FROM finance_ledger WHERE ${inWindow(sql`occurred_at`,window)}
      GROUP BY entry_type
    `);
    return { rows, ledgerRows, cashProjection: projectCashMovements(groups.rows as CashMovementTotal[]) };
  });
}
