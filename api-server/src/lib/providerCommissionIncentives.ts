import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import { bookingsTable, providerCommissionIncentivesTable } from "@workspace/db/schema";
import { and, eq, gte, lte, sql } from "drizzle-orm";
import { bookingMonthBounds } from "../domain/booking-schedule";
import { chooseCommissionIncentive } from "../domain/billingPromotions";
import { notifyUser } from "./notifications";
import { registerJobHandler } from "./queue";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const noticeJob = "billing.discount-applied";
type Notice = {
  id: string;
  userId: string;
  bookingId: string;
  bookingLabel: string;
  discount: number;
  amountDue: number;
} & ({ kind: "commission"; percent: number } | { kind: "customer" });

export async function getCommissionIncentive(
  tx: Transaction, providerId: string, completedAt: Date, jobValue: number, commission: number,
) {
  if (commission <= 0) return null;
  const rules = await tx.select().from(providerCommissionIncentivesTable).where(and(
    eq(providerCommissionIncentivesTable.isActive, true),
    lte(providerCommissionIncentivesTable.minimumJobValue, jobValue),
    sql`(${providerCommissionIncentivesTable.audience} = 'all' OR ${providerId} = ANY(${providerCommissionIncentivesTable.providerIds}))`,
  ));
  if (rules.length === 0) return null;
  const { start, end } = bookingMonthBounds(completedAt);
  const [previous] = await tx.select({
    count: sql<number>`count(*)::int`,
    amount: sql<number>`coalesce(sum(coalesce(${bookingsTable.price}, 0)::bigint + coalesce(${bookingsTable.visitCharge}, 0)), 0)`,
  }).from(bookingsTable).where(and(
    eq(bookingsTable.providerId, providerId),
    eq(bookingsTable.status, "completed"),
    gte(bookingsTable.jobCompletedAt, start),
    sql`${bookingsTable.jobCompletedAt} < ${end.toISOString()}::timestamptz AT TIME ZONE 'UTC'`,
  ));
  return chooseCommissionIncentive(rules, {
    providerId, jobValue, commission, previousJobs: previous?.count ?? 0, previousJobValue: Number(previous?.amount || 0),
  });
}

export async function recordBillingDiscountNotice(
  tx: Transaction,
  detail: Omit<Extract<Notice, { kind: "commission" }>, "id"> | Omit<Extract<Notice, { kind: "customer" }>, "id">,
) {
  const notice: Notice = { id: randomUUID(), ...detail };
  await tx.execute(sql`
    INSERT INTO background_jobs (id, name, payload, max_attempts, available_at)
    VALUES (${notice.id}, ${noticeJob}, ${JSON.stringify(notice)}::jsonb, 5, now())
  `);
}

registerJobHandler<Notice>(noticeJob, async notice => {
  const { id, userId, bookingId, bookingLabel, discount, amountDue } = notice;
  const commission = notice.kind === "commission";
  const title = commission ? "Commission discount applied · کمیشن میں رعایت" : "Booking discount applied · بل میں رعایت";
  const body = commission
    ? `Job ${bookingLabel}: ${notice.percent}% off Athoo commission. You saved Rs. ${discount}. Commission for this job is Rs. ${amountDue}.
کام ${bookingLabel} پر اتھو کمیشن میں ${notice.percent}٪ رعایت دی گئی۔ آپ کی بچت ${discount} روپے ہے اور اس کام کا کمیشن ${amountDue} روپے ہے۔`
    : `Booking ${bookingLabel}: you saved Rs. ${discount}. Your final bill is Rs. ${amountDue}.
بکنگ ${bookingLabel} کے بل پر ${discount} روپے کی رعایت دی گئی۔ آپ کا حتمی بل ${amountDue} روپے ہے۔`;
  const result = await notifyUser({
    id, userId, type: "booking", title, body,
    link: `/bookings/${bookingId}`,
    data: { role: commission ? "provider" : "customer", bookingId, discount, amountDue },
  });
  if (!result.created) {
    // A retry after persistence may find the existing notification.
    const saved = await db.query.notificationsTable.findFirst({ columns: { id: true }, where: (row, { eq }) => eq(row.id, id) });
    if (!saved) throw new Error("Could not save the billing discount notification");
  }
});
