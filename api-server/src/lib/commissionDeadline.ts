import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import { authSessionsTable, usersTable } from "@workspace/db/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  COMMISSION_BLOCK_DAY,
  COMMISSION_LIMIT_REASON,
  COMMISSION_OVERDUE_REASON,
  COMMISSION_WARNING_DAYS,
} from "../domain/commissionDeadline";
import { notifyUser } from "./notifications";
import { registerJobHandler } from "./queue";
import { disconnectUserSessions } from "./sessionConnections";

const NOTICE_JOB = "commission.deadline-notice";
const DAY_MS = 24 * 60 * 60 * 1000;
const [firstWarning, finalWarning] = COMMISSION_WARNING_DAYS;

type CommissionNotice = { id: string; providerId: string; cycle: string; stage: number };

registerJobHandler<CommissionNotice>(NOTICE_JOB, async ({ id, providerId, cycle, stage }) => {
  const provider = await db.query.usersTable.findFirst({
    where: eq(usersTable.id, providerId),
    columns: { commissionOutstandingSince: true, commissionReminderStage: true, isDeactivated: true, accountStatus: true },
  });
  if (provider?.commissionOutstandingSince?.toISOString() !== cycle || provider.isDeactivated ||
      provider.accountStatus !== "active" || provider.commissionReminderStage !== stage) return;
  const blocked = stage === COMMISSION_BLOCK_DAY;
  const result = await notifyUser({
    id,
    userId: providerId,
    type: "account",
    title: blocked ? "Commission payment required" : "Your commission payment is due soon",
    body: blocked
      ? "Pay your outstanding commission to restore access to provider jobs."
      : `Please pay your outstanding commission within ${COMMISSION_BLOCK_DAY - stage} days to keep accepting jobs.`,
    link: "/pay-commission",
    data: { role: "provider", screen: "pay-commission" },
  });
  if (!result.created) throw new Error("Commission notice could not be saved");
});

export async function sweepCommissionDeadlines(now = new Date()): Promise<void> {
  const cutoff = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
  const revoked = await db.transaction(async (tx) => {
    const { rows } = await tx.execute<{ id: string; cycle: string; stage: number }>(sql`
      SELECT id, to_char(commission_outstanding_since, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS cycle,
        CASE WHEN commission_outstanding_since <= ${cutoff(COMMISSION_BLOCK_DAY)}::timestamp THEN ${COMMISSION_BLOCK_DAY}::int
             WHEN commission_outstanding_since <= ${cutoff(finalWarning)}::timestamp THEN ${finalWarning}::int
             ELSE ${firstWarning}::int END AS stage
      FROM users
      WHERE NOT EXISTS (
          SELECT 1 FROM bookings
          WHERE bookings.provider_id = users.id AND bookings.status IN ('started', 'in_progress')
        )
        AND role = 'provider' AND pending_commission > 0 AND is_deactivated = false AND account_status = 'active'
        AND (
          (commission_outstanding_since <= ${cutoff(COMMISSION_BLOCK_DAY)}::timestamp AND commission_reminder_stage < ${COMMISSION_BLOCK_DAY})
          OR (commission_outstanding_since <= ${cutoff(finalWarning)}::timestamp AND commission_reminder_stage < ${finalWarning})
          OR (commission_outstanding_since <= ${cutoff(firstWarning)}::timestamp AND commission_reminder_stage < ${firstWarning})
        )
        AND (is_blocked = false OR blocked_reason = ${COMMISSION_LIMIT_REASON})
      ORDER BY commission_outstanding_since, id
      LIMIT 100
      FOR UPDATE SKIP LOCKED
    `);
    const restricted: string[] = [];
    for (const provider of rows) {
      const overdue = provider.stage === COMMISSION_BLOCK_DAY;
      await tx.update(usersTable).set({
        commissionReminderStage: provider.stage,
        ...(overdue ? { isBlocked: true, isAvailable: false, blockedReason: COMMISSION_OVERDUE_REASON, updatedAt: now } : {}),
      }).where(eq(usersTable.id, provider.id));
      if (overdue) restricted.push(provider.id);

      const notice: CommissionNotice = {
        id: randomUUID(), providerId: provider.id, stage: provider.stage,
        cycle: provider.cycle,
      };
      await tx.execute(sql`
        INSERT INTO background_jobs (id, name, payload, max_attempts, available_at)
        VALUES (${notice.id}, ${NOTICE_JOB}, ${JSON.stringify(notice)}::jsonb, 5, now())
      `);
    }
    if (restricted.length) {
      await tx.update(authSessionsTable)
        .set({ revokedAt: now, revokeReason: "commission_overdue" })
        .where(and(inArray(authSessionsTable.userId, restricted), isNull(authSessionsTable.revokedAt)));
    }
    return restricted;
  });
  for (const providerId of revoked) disconnectUserSessions(providerId, undefined, "commission_overdue");
}
