import { db } from "@workspace/db";
import { bookingsTable, promotionsTable } from "@workspace/db/schema";
import { and, eq, isNull, ne, sql } from "drizzle-orm";

export function promoAudienceAllows(audience: string, role: string): boolean {
  return (role === "customer" || role === "provider") && (audience === "both" || audience === role);
}

export async function hasPromoBookingRedemption(
  reader: Pick<typeof db, "query">,
  promotionId: string,
  accountId: string,
  excludeBookingId?: string,
): Promise<boolean> {
  return Boolean(await reader.query.bookingsTable.findFirst({
    columns: { id: true },
    where: and(
      eq(bookingsTable.promotionId, promotionId),
      eq(bookingsTable.customerId, accountId),
      isNull(bookingsTable.promoUsageReleasedAt),
      excludeBookingId ? ne(bookingsTable.id, excludeBookingId) : undefined,
    ),
  }));
}

export async function releaseBookingPromotion(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  bookingId: string,
  cancelledAt: Date,
): Promise<void> {
  const [released] = await tx.update(bookingsTable)
    .set({ promoUsageReleasedAt: cancelledAt })
    .where(and(
      eq(bookingsTable.id, bookingId),
      sql`${bookingsTable.promotionId} IS NOT NULL`,
      sql`${bookingsTable.promoUsageReservedAt} IS NOT NULL`,
      isNull(bookingsTable.promoUsageReleasedAt),
    ))
    .returning({ promotionId: bookingsTable.promotionId });
  if (!released?.promotionId) return;
  await tx.update(promotionsTable)
    .set({ usedCount: sql`greatest(coalesce(${promotionsTable.usedCount}, 0) - 1, 0)`, updatedAt: cancelledAt })
    .where(eq(promotionsTable.id, released.promotionId));
}
