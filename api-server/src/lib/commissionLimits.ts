import { getCommissionIncentive } from "./providerCommissionIncentives";
import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import { bookingsTable, usersTable } from "@workspace/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { COMMISSION_LIMIT_REASON, COMMISSION_LIMIT_THRESHOLDS, commissionThresholdMask, currentCommissionLimit, providerCommissionLimit } from "../domain/commissionDeadline";
import { calculateTimedInvoice } from "../domain/invoiceCalculation";
import { getPlatformSettings } from "./admin";
import { notifyUser } from "./notifications";
import { registerJobHandler } from "./queue";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Provider = typeof usersTable.$inferSelect;
type Notice = { id: string; userId: string; limit: number; threshold: number; activeWork: boolean };
const jobName = "commission.limit-notice";

registerJobHandler<Notice>(jobName, async notice => {
  const result = await notifyUser({
    id: notice.id,
    userId: notice.userId,
    type: "account",
    title: notice.threshold === 100 ? "Commission limit reached" : `Commission balance at ${notice.threshold}%`,
    body: notice.activeWork
      ? `This estimate includes your current job. You can finish it. If your dues reach Rs. ${notice.limit.toLocaleString()}, pay them before taking new work.`
      : `Your commission limit is Rs. ${notice.limit.toLocaleString()}. Check your commission balance in the wallet.`,
    link: "/pay-commission",
    data: { role: "provider", screen: "pay-commission" },
  });
  if (!result.created) throw new Error("Commission limit notice could not be saved");
});

export async function recordCommissionThresholds(
  tx: Transaction,
  provider: Provider,
  balance: number,
  limit: number,
  activeWork: boolean,
): Promise<number> {
  const nextMask = commissionThresholdMask(balance, limit);
  const addedMask = nextMask & ~provider.commissionThresholdMask;
  for (const [index, threshold] of COMMISSION_LIMIT_THRESHOLDS.entries()) {
    if ((addedMask & (1 << index)) === 0) continue;
    const notice: Notice = { id: randomUUID(), userId: provider.id, limit, threshold, activeWork };
    await tx.execute(sql`
      INSERT INTO background_jobs (id, name, payload, max_attempts, available_at)
      VALUES (${notice.id}, ${jobName}, ${JSON.stringify(notice)}::jsonb, 5, now())
    `);
  }
  return nextMask;
}

let providerCursor = "";

export async function sweepCommissionLimits(now = new Date()): Promise<void> {
  const policy = await getPlatformSettings({ fresh: true });
  const defaultLimit = currentCommissionLimit(policy, now.getTime());
  const { rows } = await db.execute<{ id: string }>(sql`
    SELECT u.id FROM users u
    CROSS JOIN LATERAL (
      SELECT coalesce(nullif(u.commission_limit, 0), ${defaultLimit}::int) AS amount
    ) AS commission_limit
    CROSS JOIN LATERAL (
      SELECT coalesce(u.pending_commission, 0)::bigint AS pending
    ) AS dues
    WHERE u.id > ${providerCursor}
      AND u.role = 'provider' AND u.account_status = 'active' AND NOT u.is_deactivated
      AND (
        EXISTS (SELECT 1 FROM bookings b WHERE b.provider_id = u.id AND b.status IN ('started', 'in_progress'))
        OR u.commission_threshold_mask <> (
          CASE WHEN dues.pending * 100 >= commission_limit.amount::bigint * 50 THEN 1 ELSE 0 END +
          CASE WHEN dues.pending * 100 >= commission_limit.amount::bigint * 75 THEN 2 ELSE 0 END +
          CASE WHEN dues.pending * 100 >= commission_limit.amount::bigint * 90 THEN 4 ELSE 0 END +
          CASE WHEN dues.pending >= commission_limit.amount THEN 8 ELSE 0 END
        )
        OR (dues.pending >= commission_limit.amount AND NOT u.is_blocked)
        OR (dues.pending = 0 AND u.blocked_reason = ${COMMISSION_LIMIT_REASON})
      )
    ORDER BY u.id LIMIT 100
  `);
  providerCursor = rows.length === 100 ? rows[rows.length - 1].id : "";
  for (const { id } of rows) {
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT id FROM users WHERE id = ${id} FOR UPDATE`);
      const provider = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, id) });
      if (!provider || provider.role !== "provider" || provider.isDeactivated || provider.accountStatus !== "active") return;

      const active = await tx.query.bookingsTable.findFirst({
        where: and(eq(bookingsTable.providerId, id), inArray(bookingsTable.status, ["started", "in_progress"])),
      });
      const pending = Number(provider.pendingCommission || 0);
      const limit = providerCommissionLimit(provider, policy, now.getTime());
      const projection = active?.jobStartedAt ? calculateTimedInvoice({
        ratePerHour: active.ratePerHour,
        visitCharge: active.visitCharge,
        fallbackServiceAmount: active.price,
        jobStartedAt: active.jobStartedAt,
        jobCompletedAt: now,
        commissionRate: policy.commissionRate,
        commissionIncludesVisitCharge: String(process.env.COMMISSION_INCLUDES_VISIT_CHARGE || "true").toLowerCase() !== "false",
      }) : null;
      const incentive = projection ? await getCommissionIncentive(tx, id, now, projection.totalAmount, projection.commissionAmount) : null;
      const projected = Math.max(0, (projection?.commissionAmount ?? 0) - (incentive?.discount ?? 0));
      const balance = pending + projected;
      const mask = commissionThresholdMask(balance, limit);
      const manualBlock = provider.isBlocked && provider.blockedReason !== COMMISSION_LIMIT_REASON;
      const mayUpdateBlock = !manualBlock && !active;
      const shouldBlock = pending >= limit || (pending > 0 && provider.blockedReason === COMMISSION_LIMIT_REASON);
      const blockChanged = mayUpdateBlock && Boolean(provider.isBlocked) !== shouldBlock;
      if (mask === provider.commissionThresholdMask && !blockChanged) return;

      await tx.update(usersTable).set({
        commissionThresholdMask: await recordCommissionThresholds(tx, provider, balance, limit, Boolean(active)),
        ...(blockChanged ? {
          isBlocked: shouldBlock,
          blockedReason: shouldBlock ? COMMISSION_LIMIT_REASON : null,
          ...(shouldBlock ? { isAvailable: false } : {}),
        } : {}),
        updatedAt: now,
      }).where(eq(usersTable.id, id));
    });
  }
}
