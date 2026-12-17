import { db } from "@workspace/db";
import { bookingsTable, broadcastPromotionIntentsTable, promotionsTable } from "@workspace/db/schema";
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


export class BroadcastPromotionError extends Error {
  constructor(message: string, readonly code: string, readonly status = 409) {
    super(message);
  }
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function validateBroadcastPromo(
  reader: Pick<typeof db, "query">,
  promo: typeof promotionsTable.$inferSelect | undefined,
  customerId: string,
  now: Date,
) {
  if (!promo || !promo.isActive || !promoAudienceAllows(promo.audience, "customer") ||
      (promo.validFrom && promo.validFrom > now) || (promo.validUntil && promo.validUntil < now) ||
      (promo.maxUses != null && (promo.usedCount ?? 0) >= promo.maxUses)) {
    throw new BroadcastPromotionError("This promo is unavailable. Remove it to continue at the original price.", "BROADCAST_PROMO_UNAVAILABLE");
  }
  if (promo.oneUsePerUser && await hasPromoBookingRedemption(reader, promo.id, customerId)) {
    throw new BroadcastPromotionError("This promo has already been used by this account.", "PROMO_ALREADY_USED");
  }
  return promo;
}

export async function prepareBroadcastPromo(tx: Transaction, requestId: string, customerId: string, rawCode: unknown) {
  if (rawCode == null || rawCode === "") return false;
  const code = typeof rawCode === "string" ? rawCode.trim().toUpperCase() : "";
  if (!/^[A-Z0-9_-]{2,64}$/.test(code)) {
    throw new BroadcastPromotionError("Enter a valid promo code.", "PROMO_CODE_INVALID", 400);
  }
  const record = await tx.query.promotionsTable.findFirst({ where: eq(promotionsTable.code, code) });
  const promo = await validateBroadcastPromo(tx, record, customerId, new Date());
  await tx.insert(broadcastPromotionIntentsTable).values({
    broadcastId: requestId, promotionId: promo.id, promoCode: promo.code, discountType: promo.discountType,
    discountValue: promo.discountValue, minBookingValue: promo.minBookingValue, maxDiscountAmount: promo.maxDiscountAmount,
  });
  return true;
}

export async function claimBroadcastPromo(tx: Transaction, requestId: string, customerId: string) {
  const intent = await tx.query.broadcastPromotionIntentsTable.findFirst({
    where: eq(broadcastPromotionIntentsTable.broadcastId, requestId),
  });
  if (!intent) return null;
  const [record] = await tx.select().from(promotionsTable).where(eq(promotionsTable.id, intent.promotionId)).for("update");
  const now = new Date();
  const promo = await validateBroadcastPromo(tx, record, customerId, now);
  if (promo.code !== intent.promoCode || promo.discountType !== intent.discountType || promo.discountValue !== intent.discountValue ||
      promo.minBookingValue !== intent.minBookingValue || promo.maxDiscountAmount !== intent.maxDiscountAmount) {
    throw new BroadcastPromotionError("This promo’s terms changed. Remove it to continue at the original price.", "BROADCAST_PROMO_CHANGED");
  }
  await tx.update(promotionsTable).set({
    usedCount: sql`coalesce(${promotionsTable.usedCount}, 0) + 1`,
    updatedAt: now,
  }).where(eq(promotionsTable.id, promo.id));
  return {
    promotionId: intent.promotionId, promoCode: intent.promoCode, promoDiscountType: intent.discountType,
    promoDiscountValue: intent.discountValue, promoMinBookingValue: intent.minBookingValue,
    promoMaxDiscountAmount: intent.maxDiscountAmount, promoUsageReservedAt: now,
  };
}
