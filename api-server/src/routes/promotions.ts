import { boundedWholeAmount } from "../domain/bookingAmounts";
import { calculateBillingDiscount } from "../domain/billingPromotions";
import { hasPromoBookingRedemption, promoAudienceAllows } from "../lib/promotionEligibility";
import { Router, type Response } from "express";
import { logger } from "../lib/logger";
import { db } from "@workspace/db";
import { promotionsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { requireAuth, type AuthRequest } from "../middlewares/auth";

const router = Router();

router.post("/validate", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const code = typeof req.body?.code === "string" ? req.body.code.trim().toUpperCase() : "";
    const bookingValue = boundedWholeAmount(req.body?.bookingValue ?? 0, { min: 0, max: 2_147_483_647 });
    if (!/^[A-Z0-9_-]{2,40}$/.test(code)) {
      res.status(400).json({ error: "Promo code required" });
      return;
    }
    if (bookingValue === null) return void res.status(400).json({ error: "Enter a valid whole-rupee booking value" });
    const promo = await db.query.promotionsTable.findFirst({
      where: eq(promotionsTable.code, code),
    });
    if (!promo || !promo.isActive) {
      res.status(404).json({ error: "Invalid or expired promo code" });
      return;
    }
    if (!promoAudienceAllows(promo.audience, req.user!.role)) {
      return void res.status(403).json({ error: "This promo is unavailable for your account type" });
    }
    if (promo.oneUsePerUser && await hasPromoBookingRedemption(db, promo.id, req.user!.userId)) {
      return void res.status(409).json({ error: "You have already used this promo code" });
    }
    const now = new Date();
    if (promo.validFrom && promo.validFrom > now) {
      res.status(400).json({ error: "This promo is not active yet" });
      return;
    }
    if (promo.validUntil && promo.validUntil < now) {
      res.status(400).json({ error: "This promo has expired" });
      return;
    }
    if (promo.maxUses != null && (promo.usedCount || 0) >= promo.maxUses) {
      res.status(400).json({ error: "This promo has reached its usage limit" });
      return;
    }
    const discount = calculateBillingDiscount(promo, bookingValue);
    res.json({
      promo: {
        id: promo.id,
        code: promo.code,
        description: promo.description,
        discountType: promo.discountType,
        discountValue: promo.discountValue,
        minBookingValue: promo.minBookingValue,
        maxDiscountAmount: promo.maxDiscountAmount,
      },
      discount,
      finalAmount: Math.max(0, bookingValue - discount),
    });
  } catch (e) {
    logger.error({ err: e }, "promo validate error");
    res.status(500).json({ error: "Failed to validate promo code" });
  }
});

// Promo consumption must be tied to an actual booking transaction.
// The current booking schema/workflow has no promotionId/promoCode redemption
// record, so a standalone counter mutation would let any authenticated user
// consume promo inventory without creating a booking.
router.post("/redeem", requireAuth, async (_req: AuthRequest, res: Response) => {
  res.status(409).json({
    error: "Promo redemption is available only through a booking transaction.",
    code: "PROMO_REDEMPTION_REQUIRES_BOOKING",
  });
});

export default router;

