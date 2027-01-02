import { persistAdminNotification, publishAdminNotification } from "../lib/adminNotifications";
import { parsePlainText } from "../lib/contentSecurity";
import { UPLOADED_VIDEO_TYPES } from "../lib/uploadContentPolicy";
import { calculateBillingDiscount } from "../domain/billingPromotions";
import { getCommissionIncentive, recordBillingDiscountNotice } from "../lib/providerCommissionIncentives";
import { hasPromoBookingRedemption, promoAudienceAllows, releaseBookingPromotion } from "../lib/promotionEligibility";
import crypto from "crypto";
import { rateLimit } from "../lib/rateLimits";
import { logger } from "../lib/logger";
import { Router, type Response } from "express";
import { db } from "@workspace/db";
import { bookingPromoReimbursementsTable, bookingsTable, negotiationsTable, serviceCategoriesTable, usersTable, invoicesTable, promotionsTable } from "@workspace/db/schema";
import { and, eq, inArray, desc, not, gte, gt, lt, lte, or, sql, isNull } from "drizzle-orm";
import { requireAuth, type AuthRequest } from "../middlewares/auth";
import { getPlatformSettings } from "../lib/admin";
import { hasAdminPermission } from "../lib/adminPermissions";
import { emitToUser, emitToRole, type EventName } from "../lib/eventBus";
import { notifyUser } from "../lib/notifications";
import { activeWorkHttpPayload, getCustomerActiveWorkBlock, getProviderActiveWorkBlock, lockActiveWorkSubjects } from "../lib/businessRules";
import { boundedWholeAmount, MAX_HOURLY_OFFER_PKR, MAX_TRAVEL_CHARGE_PKR } from "../domain/bookingAmounts";
import { canTransitionBookingStatus, isBookingStatus, type BookingStatus } from "../domain/booking-status";
import { ReviewSubmissionError, submitBookingReview } from "../domain/reviews";
import { bookingJobSite, jobCoordinatePair, bookingArrivalPolicy } from "../domain/jobSite";
import { haversineKm } from "../maps/utils";
import { providerScheduleAllows, providerWithinRadius } from "../lib/providerAvailability";
import { providerCommissionLimit, COMMISSION_LIMIT_REASON } from "../domain/commissionDeadline";
import { recordCommissionThresholds } from "../lib/commissionLimits";
import { calculateTimedInvoice } from "../domain/invoiceCalculation";
import { bookingWindowError, parseScheduledDateTime } from "../domain/booking-schedule";
import { normalizeStoredObjectPath } from "../lib/storageSecurity";
import { isCleanOwnedUploadObjectPath } from "../lib/verifiedUploads";
import { assertLocationInActiveServiceArea, locationColumns, LocationIntegrityError, parseCanonicalLocation } from "../lib/locationIntegrity";
import { recordUserEvent } from "../lib/userAudit";


type BookingCursor = { updatedAt: string; id: string };

function encodeBookingCursor(row: { updatedAt: Date | string | null; id: string }): string {
  const updatedAt = row.updatedAt instanceof Date ? row.updatedAt.toISOString() : new Date(String(row.updatedAt || 0)).toISOString();
  return Buffer.from(JSON.stringify({ updatedAt, id: row.id }), "utf8").toString("base64url");
}

function decodeBookingCursor(value: unknown): BookingCursor | null {
  if (typeof value !== "string" || !value.trim() || value.length > 500) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as BookingCursor;
    const date = new Date(parsed.updatedAt);
    if (!parsed.id || parsed.id.length > 100 || Number.isNaN(date.getTime())) return null;
    return { updatedAt: date.toISOString(), id: parsed.id };
  } catch {
    return null;
  }
}

function broadcastBookingUpdate(
  booking: any,
  event: EventName = "booking:updated",
  extra: Record<string, unknown> = {},
) {
  if (!booking) return;
  if (booking.customerId) emitToUser(booking.customerId, event, {
    ...extra, booking: sanitizeBookingForViewer(booking, "customer", booking.customerId),
  });
  if (booking.providerId) emitToUser(booking.providerId, event, {
    ...extra, booking: sanitizeBookingForViewer(booking, "provider", booking.providerId),
  });
}

const router = Router();

// Authenticated account limits cannot be reset by changing IP or regenerating a PIN.
const bookingPinVerifyLimiter = rateLimit("verify-booking-pin", {
  windowMs: 3 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as AuthRequest).user!.userId,
  message: { error: "Too many PIN attempts. Please wait before trying again.", code: "RATE_LIMITED" },
});
const bookingPinGenerateLimiter = rateLimit("generate-booking-pin", {
  windowMs: 3 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as AuthRequest).user!.userId,
  message: { error: "Too many PIN requests. Please wait before trying again.", code: "RATE_LIMITED" },
});

type AllowedStatus = BookingStatus;

// Job OTP (PIN) lifetime — 3 minutes per spec.
const PIN_TTL_MS = 3 * 60 * 1000;

function pinExpiry(): Date {
  return new Date(Date.now() + PIN_TTL_MS);
}

function isPinExpired(expiresAt: Date | null | undefined): boolean {
  if (!expiresAt) return true;
  return new Date(expiresAt).getTime() <= Date.now();
}

function generateId(): string {
  return crypto.randomUUID();
}

function generatePublicId(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const rand = crypto.randomInt(10000, 100000);
  return `ATH-${y}${m}${d}-${rand}`;
}

function generatePin(): string {
  return crypto.randomInt(1000, 10000).toString();
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizePromoCode(value: unknown): string {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!code) return "";
  if (code.length > 64 || !/^[A-Z0-9_-]+$/.test(code)) {
    throw new PromoBookingError(400, "Invalid promo code format", "PROMO_CODE_INVALID");
  }
  return code;
}

class PromoBookingError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

async function assertBookingProviderCanAccept(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], booking: typeof bookingsTable.$inferSelect) {
  const provider = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, booking.providerId) });
  if (!provider || !provider.isAvailable || provider.isBlocked || provider.isDeactivated || provider.verificationStatus !== "approved") {
    throw new PromoBookingError(409, provider?.blockedReason || "Provider cannot accept this booking right now", "PROVIDER_NOT_AVAILABLE");
  }
  const block = await getProviderActiveWorkBlock(booking.providerId, { excludeBookingId: booking.id, slot: booking }, tx);
  if (block.blocked) throw new PromoBookingError(409, block.message || "Provider is unavailable for this time", block.code || "PROVIDER_BUSY");
}

const isAllowedStatus = isBookingStatus;

async function getBookingOr404(id: string, res: Response) {
  const booking = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, id) });
  if (!booking) {
    res.status(404).json({ error: "Booking not found" });
    return null;
  }
  return booking;
}

function sanitizeBookingForViewer(
  booking: Record<string, any>,
  viewerRole: string,
  viewerUserId: string,
) {
  const safeBooking = { ...booking } as Record<string, any>;
  const isProviderViewer = viewerRole === "provider" && booking.providerId === viewerUserId;

  if (!isProviderViewer && viewerRole !== "admin") {
    delete safeBooking.customerPhone;
    delete safeBooking.providerPhone;
    delete safeBooking.providerIncentiveId;
    delete safeBooking.commissionDiscountAmount;
  }

  if (isProviderViewer) {
    delete safeBooking.startPin;
    delete safeBooking.completePin;
  }

  return safeBooking;
}

async function enrichBookings(bookings: any[], role: string, userId: string) {
  const uniqueIds = [...new Set(bookings.flatMap((b: any) => [b.customerId, b.providerId]))] as string[];
  const profiles = uniqueIds.length
    ? await db.select({
        id: usersTable.id,
        profileImage: usersTable.profileImage,
        profileColor: usersTable.profileColor,
      }).from(usersTable).where(inArray(usersTable.id, uniqueIds))
    : [];

  const profileMap = Object.fromEntries(
    profiles.map((profile) => [profile.id, profile])
  );

  return bookings.map((b: any) =>
    sanitizeBookingForViewer(
      {
        ...b,
        customerProfileImage: profileMap[b.customerId]?.profileImage ?? null,
        customerProfileColor: profileMap[b.customerId]?.profileColor ?? null,
        providerProfileImage: profileMap[b.providerId]?.profileImage ?? null,
        providerProfileColor: profileMap[b.providerId]?.profileColor ?? null,
      },
      role,
      userId,
    )
  );
}

async function completeBookingWithInvoice(args: {
  bookingId: string;
  providerId: string;
  completionPin: string;
}) {
  const settings = await getPlatformSettings({ fresh: true });
  const commissionRate = Number(settings.commissionRate || 0);
  const commissionIncludesVisitCharge = String(process.env.COMMISSION_INCLUDES_VISIT_CHARGE || "true").toLowerCase() !== "false";
  return db.transaction(async (tx) => {
    // Serialize completion attempts for this booking. This protects the invoice,
    // commission ledger and provider counters from double-taps and retries.
    await tx.execute(sql`SELECT id FROM bookings WHERE id = ${args.bookingId} FOR UPDATE`);
    const booking = await tx.query.bookingsTable.findFirst({
      where: eq(bookingsTable.id, args.bookingId),
    });
    if (!booking) return { status: 404 as const, error: "Booking not found" };
    if (booking.providerId !== args.providerId) {
      return { status: 403 as const, error: "Only the assigned provider can verify the completion PIN" };
    }
    if (booking.status !== "in_progress") {
      return {
        status: 409 as const,
        error: booking.status === "completed"
          ? "This booking has already been completed."
          : "Only in-progress bookings can be completed",
        code: "BOOKING_COMPLETE_CONFLICT",
      };
    }
    if (!booking.completePin) {
      return { status: 400 as const, error: "No active PIN. Generate a fresh completion PIN." };
    }
    if (isPinExpired(booking.completePinExpiresAt)) {
      return { status: 400 as const, error: "This PIN has expired. Generate a new one." };
    }
    if (booking.completePin !== args.completionPin) {
      return { status: 400 as const, error: "Incorrect PIN. Ask the customer for the current 4-digit code." };
    }

    await tx.execute(sql`SELECT id FROM users WHERE id = ${booking.providerId} FOR UPDATE`);
    const provider = await tx.query.usersTable.findFirst({
      where: eq(usersTable.id, booking.providerId),
    });
    if (!provider) return { status: 404 as const, error: "Provider not found" };

    const completedAt = new Date();
    const calculation = calculateTimedInvoice({
      ratePerHour: booking.ratePerHour,
      visitCharge: booking.visitCharge,
      fallbackServiceAmount: booking.price,
      jobStartedAt: booking.jobStartedAt,
      jobCompletedAt: completedAt,
      commissionRate,
      commissionIncludesVisitCharge,
    });
    const promoDiscountAmount = calculateBillingDiscount({
      discountType: booking.promoDiscountType,
      discountValue: booking.promoDiscountValue,
      minBookingValue: booking.promoMinBookingValue,
      maxDiscountAmount: booking.promoMaxDiscountAmount,
    }, calculation.totalAmount);
    const customerTotalAmount = Math.max(0, calculation.totalAmount - promoDiscountAmount);
    const incentive = await getCommissionIncentive(tx, provider.id, completedAt, calculation.totalAmount, calculation.commissionAmount);
    const commissionDiscount = incentive?.discount ?? 0;
    const netCommission = calculation.commissionAmount - commissionDiscount;
    const providerAmount = calculation.providerAmount + commissionDiscount;

    const nextPending = Number(provider.pendingCommission || 0) + netCommission;
    const commissionLimit = providerCommissionLimit(provider, settings, completedAt.getTime());
    const shouldBlock = nextPending > 0 && nextPending >= commissionLimit;
    const preserveExistingBlock = Boolean(provider.isBlocked && provider.blockedReason !== COMMISSION_LIMIT_REASON);

    const [completedBooking] = await tx.update(bookingsTable)
      .set({
        status: "completed",
        completePin: null,
        completePinExpiresAt: null,
        price: calculation.serviceAmount,
        commissionRate: calculation.commissionRate,
        commissionAmount: netCommission,
        commissionDiscountAmount: commissionDiscount,
        customerDiscountAmount: promoDiscountAmount,
        providerIncentiveId: incentive?.rule.id ?? null,
        providerAmount,
        jobCompletedAt: completedAt,
        updatedAt: completedAt,
      })
      .where(and(
        eq(bookingsTable.id, args.bookingId),
        eq(bookingsTable.status, "in_progress"),
        eq(bookingsTable.completePin, args.completionPin),
        gte(bookingsTable.completePinExpiresAt, completedAt),
      ))
      .returning();

    if (!completedBooking) {
      return {
        status: 409 as const,
        error: "This booking was already completed or the PIN changed. Please refresh and try again.",
        code: "BOOKING_COMPLETE_CONFLICT",
      };
    }

    await tx.update(usersTable).set({
      totalJobs: Number(provider.totalJobs || 0) + 1,
      totalCommission: Number(provider.totalCommission || 0) + netCommission,
      pendingCommission: nextPending,
      commissionThresholdMask: await recordCommissionThresholds(tx, provider, nextPending, commissionLimit, false),
      isBlocked: preserveExistingBlock || shouldBlock,
      ...(shouldBlock ? { isAvailable: false } : {}),
      blockedReason: preserveExistingBlock ? provider.blockedReason : shouldBlock ? COMMISSION_LIMIT_REASON : null,
      updatedAt: completedAt,
    }).where(eq(usersTable.id, provider.id));

    const existingInvoice = await tx.select({ id: invoicesTable.id })
      .from(invoicesTable)
      .where(eq(invoicesTable.bookingId, booking.id))
      .limit(1);

    if (existingInvoice.length === 0) {
      const sequenceResult = await tx.execute<{ next_value: string }>(
        sql`select nextval('athoo_invoice_number_seq')::text as next_value`,
      );
      const nextNum = Number(sequenceResult.rows[0]?.next_value || 0);
      if (!Number.isSafeInteger(nextNum) || nextNum <= 0) {
        throw new Error("Failed to allocate invoice number");
      }
      const invoiceNumber = `ATH-${String(nextNum).padStart(6, "0")}`;
      await tx.insert(invoicesTable).values({
        id: crypto.randomUUID(),
        invoiceNumber,
        bookingId: booking.id,
        bookingPublicId: booking.publicId,
        customerId: booking.customerId,
        providerId: booking.providerId,
        customerName: booking.customerName,
        providerName: booking.providerName,
        service: booking.service,
        address: booking.address,
        locationCity: booking.locationCity || null,
        locationArea: booking.locationArea || null,
        locationCountryCode: booking.locationCountryCode || null,
        scheduledDate: booking.scheduledDate,
        scheduledTime: booking.scheduledTime,
        ratePerHour: calculation.ratePerHour,
        durationMinutes: calculation.durationMinutes,
        jobStartedAt: booking.jobStartedAt,
        jobCompletedAt: completedAt,
        subtotal: calculation.serviceAmount,
        visitCharge: calculation.visitCharge,
        platformFee: 0,
        discountAmount: promoDiscountAmount,
        athooPromoSubsidy: promoDiscountAmount,
        totalAmount: customerTotalAmount,
        commissionAmount: netCommission,
        commissionDiscountAmount: commissionDiscount,
        providerAmount,
        status: "issued",
      });
    }

    if (incentive) {
      await recordBillingDiscountNotice(tx, {
        kind: "commission", userId: provider.id, bookingId: booking.id,
        bookingLabel: booking.publicId || booking.id,
        percent: incentive.rule.discountPercent, discount: commissionDiscount, amountDue: netCommission,
      });
    }

    if (booking.promoUsageReservedAt && promoDiscountAmount === 0) {
      await releaseBookingPromotion(tx, booking.id, completedAt);
    }
    if (promoDiscountAmount > 0) {
      await tx.insert(bookingPromoReimbursementsTable).values({
        bookingId: booking.id, providerId: provider.id, amount: promoDiscountAmount,
      });
      await recordBillingDiscountNotice(tx, {
        kind: "customer", userId: booking.customerId, bookingId: booking.id,
        bookingLabel: booking.publicId || booking.id, discount: promoDiscountAmount, amountDue: customerTotalAmount,
      });
    }

    return { status: 200 as const, booking: completedBooking };
  });
}

router.get("/summary", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const role = req.user!.role;
    if (role !== "customer" && role !== "provider") {
      return res.status(403).json({ error: "Customer or provider account required" });
    }
    const ownerCondition = role === "customer"
      ? eq(bookingsTable.customerId, userId)
      : eq(bookingsTable.providerId, userId);
    const [summary] = await db.select({
      total: sql<number>`count(*)::int`,
      completed: sql<number>`count(*) filter (where ${bookingsTable.status} = 'completed')::int`,
      active: sql<number>`count(*) filter (where ${bookingsTable.status} in ('pending','accepted','in_progress'))::int`,
      completedValue: sql<number>`coalesce(sum(case when ${bookingsTable.status} = 'completed' then coalesce(${bookingsTable.price}, 0) else 0 end), 0)::int`,
      providerValue: sql<number>`coalesce(sum(case when ${bookingsTable.status} = 'completed' then coalesce(${bookingsTable.providerAmount}, ${bookingsTable.price}, 0) else 0 end), 0)::int`,
    }).from(bookingsTable).where(ownerCondition);
    const total = Number(summary?.total || 0);
    const completed = Number(summary?.completed || 0);
    const active = Number(summary?.active || 0);
    const completedValue = Number(summary?.completedValue || 0);
    const providerValue = Number(summary?.providerValue || 0);
    return res.json({
      total,
      completed,
      active,
      totalSpent: role === "customer" ? completedValue : undefined,
      totalEarned: role === "provider" ? providerValue : undefined,
    });
  } catch (e) {
    logger.error({ err: e }, "bookings summary error");
    return res.status(500).json({ error: "Failed to load summary" });
  }
});

router.get("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (req.user!.role === "admin" && !hasAdminPermission(req.user!, "bookings.read")) {
      return void res.status(403).json({ error: "Access denied", code: "PERMISSION_REQUIRED" });
    }

    const userId = req.user!.userId;
    const role = req.user!.role;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.min(10_000, Math.max(0, Number(req.query.offset) || 0));
    const rawCursor = typeof req.query.cursor === "string" ? req.query.cursor : "";
    const cursor = rawCursor ? decodeBookingCursor(rawCursor) : null;
    if (rawCursor && !cursor) {
      res.status(400).json({ error: "Invalid booking cursor", code: "INVALID_CURSOR" });
      return;
    }

    const rawUpdatedSince = typeof req.query.updatedSince === "string" ? req.query.updatedSince.trim() : "";
    const updatedSince = rawUpdatedSince ? new Date(rawUpdatedSince) : null;
    if (updatedSince && (Number.isNaN(updatedSince.getTime()) || updatedSince.getTime() > Date.now() + 5 * 60 * 1000)) {
      res.status(400).json({ error: "Invalid updatedSince value", code: "INVALID_UPDATED_SINCE" });
      return;
    }

    const ownerCondition = role === "customer"
      ? eq(bookingsTable.customerId, userId)
      : role === "provider"
        ? eq(bookingsTable.providerId, userId)
        : undefined;
    const filters: any[] = [];
    if (ownerCondition) filters.push(ownerCondition);
    if (updatedSince) filters.push(gt(bookingsTable.updatedAt, updatedSince));
    if (cursor) {
      const cursorDate = new Date(cursor.updatedAt);
      filters.push(or(
        lt(bookingsTable.updatedAt, cursorDate),
        and(eq(bookingsTable.updatedAt, cursorDate), lt(bookingsTable.id, cursor.id)),
      )!);
    }
    const whereCondition = filters.length ? and(...filters) : undefined;
    const query = db
      .select()
      .from(bookingsTable)
      .where(whereCondition)
      .orderBy(desc(bookingsTable.updatedAt), desc(bookingsTable.id))
      .limit(limit + 1);
    const rows = offset > 0 && !cursor && !updatedSince ? await query.offset(offset) : await query;
    const hasMore = rows.length > limit;
    const bookings = rows.slice(0, limit);
    const enriched = await enrichBookings(bookings, role, userId);
    const last = bookings[bookings.length - 1];
    res.json({
      bookings: enriched,
      limit,
      offset: offset > 0 && !cursor && !updatedSince ? offset : 0,
      hasMore,
      nextCursor: hasMore && last ? encodeBookingCursor(last) : null,
      serverTime: new Date().toISOString(),
    });
  } catch (e) {
    logger.error({ err: e }, "bookings list error");
    res.status(500).json({ error: "Failed to load bookings" });
  }
});

router.get("/:id", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (req.user!.role === "admin" && !hasAdminPermission(req.user!, "bookings.read")) {
      return void res.status(403).json({ error: "Access denied", code: "PERMISSION_REQUIRED" });
    }

    const booking = await getBookingOr404(req.params.id as string, res);
    if (!booking) return;

    const userId = req.user!.userId;
    if (req.user!.role !== "admin" && booking.customerId !== userId && booking.providerId !== userId) {
      res.status(403).json({ error: "You can only view your own bookings" });
      return;
    }

    const [enrichedBooking] = await enrichBookings(
      [booking],
      req.user!.role,
      userId,
    );
    res.json({
      serverTime: new Date().toISOString(),
      booking:
        enrichedBooking ||
        sanitizeBookingForViewer(booking as any, req.user!.role, userId),
    });
  } catch (e) {
    logger.error({ err: e }, "booking get error");
    res.status(500).json({ error: "Failed to load booking" });
  }
});

router.post("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const role = req.user!.role;

    if (role !== "customer") {
      res.status(403).json({ error: "Only customers can create bookings" });
      return;
    }

    const {
      providerId: rawProviderId,
      service: rawService,
      serviceIcon: rawServiceIcon,
      description: rawDescription,
      attachment,
      videoUrl,
      address: rawAddress,
      scheduledDate: rawScheduledDate,
      scheduledTime: rawScheduledTime,
      price,
      pickedLat,
      pickedLng,
      customerLat,
      customerLng,
      latitude,
      longitude,
      clientRequestId,
      promoCode,
    } = req.body;

    const providerId = parsePlainText(rawProviderId, { min: 1, max: 120 });
    const service = parsePlainText(rawService, { min: 1, max: 160 });
    const address = parsePlainText(rawAddress, { min: 1, max: 500 });
    const scheduledDate = parsePlainText(rawScheduledDate, { min: 1, max: 10 });
    const scheduledTime = parsePlainText(rawScheduledTime, { min: 1, max: 8 });
    const description = parsePlainText(rawDescription ?? "", { max: 4000, multiline: true });
    const serviceIcon = parsePlainText(rawServiceIcon ?? "", { max: 40 });

    if (!providerId || !service || !address || !scheduledDate || !scheduledTime) {
      res.status(400).json({ error: "providerId, service, address, scheduledDate, and scheduledTime are required" });
      return;
    }

    if (description === null || serviceIcon === null || (serviceIcon && !/^[a-z0-9_-]+$/i.test(serviceIcon))) {
      res.status(400).json({ error: "Check the booking description and service icon" });
      return;
    }

    if (providerId === userId) {
      res.status(400).json({ error: "You cannot book yourself" });
      return;
    }

    const normalizedClientRequestId = typeof clientRequestId === "string" ? clientRequestId.trim() : "";
    if (!normalizedClientRequestId || normalizedClientRequestId.length > 120 || !/^[A-Za-z0-9._:-]+$/.test(normalizedClientRequestId)) {
      res.status(400).json({ error: "A valid clientRequestId is required to safely create a booking." });
      return;
    }

    const existingRequestBooking = await db.query.bookingsTable.findFirst({
      where: and(
        eq(bookingsTable.customerId, userId),
        eq(bookingsTable.clientRequestId, normalizedClientRequestId),
      ),
    });
    if (existingRequestBooking) {
      res.json({
        booking: sanitizeBookingForViewer(existingRequestBooking as any, role, userId),
        duplicate: true,
      });
      return;
    }

    const bodyPrice = boundedWholeAmount(price, { min: 0, max: MAX_HOURLY_OFFER_PKR });
    const bodyVisitCharge = boundedWholeAmount(req.body.visitCharge, { min: 0, max: MAX_TRAVEL_CHARGE_PKR });
    if (price != null && price !== "" && bodyPrice === null) {
      res.status(400).json({ error: "Enter a valid whole-rupee hourly offer", code: "INVALID_HOURLY_OFFER" });
      return;
    }
    if (req.body.visitCharge != null && req.body.visitCharge !== "" && bodyVisitCharge === null) {
      res.status(400).json({ error: "Enter a valid whole-rupee travel charge", code: "INVALID_TRAVEL_CHARGE" });
      return;
    }

    const normalizedAttachment = normalizeStoredObjectPath(attachment) || null;
    const normalizedVideoUrl = normalizeStoredObjectPath(videoUrl) || null;
    if (attachment != null && attachment !== "" && !normalizedAttachment) {
      res.status(400).json({ error: "Invalid booking attachment" });
      return;
    }
    if (videoUrl != null && videoUrl !== "" && !normalizedVideoUrl) {
      res.status(400).json({ error: "Invalid booking video" });
      return;
    }
    const [attachmentClean, videoClean] = await Promise.all([
      !normalizedAttachment || isCleanOwnedUploadObjectPath(normalizedAttachment, userId, ["shared"]),
      !normalizedVideoUrl || isCleanOwnedUploadObjectPath(normalizedVideoUrl, userId, ["shared"], UPLOADED_VIDEO_TYPES),
    ]);
    if (!attachmentClean || !videoClean) {
      res.status(400).json({ error: "Booking media must pass Athoo security scanning before use" });
      return;
    }

    const activeBlock = await getCustomerActiveWorkBlock(userId);
    if (activeBlock.blocked) {
      res.status(409).json(activeWorkHttpPayload(activeBlock));
      return;
    }

    // Load platform settings once for all policy enforcement below
    const settings = await getPlatformSettings({ fresh: true });

    // V2 canonical location snapshot. Free-text addresses are not accepted by
    // themselves because provider eligibility, maps and arrival checks depend
    // on the confirmed city/area and exact pin.
    const confirmedPin = (pickedLat != null || pickedLng != null)
      ? jobCoordinatePair(pickedLat, pickedLng)
      : (latitude != null || longitude != null) ? jobCoordinatePair(latitude, longitude) : jobCoordinatePair(customerLat, customerLng);
    if (!confirmedPin) throw new LocationIntegrityError(400, "LOCATION_COORDINATES_REQUIRED", "Confirm the complete service location pin before continuing.");
    const canonicalLocation = parseCanonicalLocation({
      ...req.body,
      address,
      // Confirmed pin takes precedence over legacy customer-device coordinates.
      latitude: confirmedPin.lat,
      longitude: confirmedPin.lng,
    });
    await assertLocationInActiveServiceArea(canonicalLocation);
    const parsedPickedLat = canonicalLocation.latitude;
    const parsedPickedLng = canonicalLocation.longitude;

    // Professional schedule validation: no past jobs and no immediate accidental bookings.
    // Server-side enforcement is mandatory because frontend date pickers can be bypassed.
    const slot = { scheduledDate: String(scheduledDate), scheduledTime: String(scheduledTime) };
    const dateTimeError = bookingWindowError(slot, settings);
    if (dateTimeError) {
      res.status(400).json({ error: dateTimeError });
      return;
    }

    // Enforce daily booking limit per customer from admin settings
    const todayStart = new Date(); todayStart.setUTCHours(0, 0, 0, 0);
    const tomorrowStart = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
    const todayBookingsCount = await db
      .select({ id: bookingsTable.id })
      .from(bookingsTable)
      .where(and(
        eq(bookingsTable.customerId, userId),
        not(eq(bookingsTable.status, "cancelled")),
        gte(bookingsTable.createdAt, todayStart),
        lt(bookingsTable.createdAt, tomorrowStart)
      ));
    if (todayBookingsCount.length >= settings.maxBookingsPerDay) {
      res.status(429).json({ error: `You can only create ${settings.maxBookingsPerDay} booking(s) per day.` });
      return;
    }

    const customer = await db.query.usersTable.findFirst({ where: eq(usersTable.id, userId) });
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });

    if (!customer || !provider) {
      res.status(400).json({ error: "Invalid customer or provider" });
      return;
    }
    if (provider.role !== "provider") {
      res.status(400).json({ error: "Selected user is not a provider" });
      return;
    }
    if (provider.isDeactivated) {
      res.status(400).json({ error: "This provider account is not active" });
      return;
    }
    const radiusMatch = providerWithinRadius(provider, parsedPickedLat, parsedPickedLng);
    if (!radiusMatch.allowed) {
      res.status(400).json({ error: `This address is outside the provider's ${radiusMatch.radiusKm || 15} km service radius.` });
      return;
    }
    if (!(await providerScheduleAllows(provider.id, String(scheduledDate), String(scheduledTime)))) {
      res.status(400).json({ error: "This provider is not available during the selected schedule. Please choose another time." });
      return;
    }

    if (provider.isBlocked || !provider.isAvailable) {
      res.status(400).json({ error: provider.blockedReason || "This provider cannot receive new bookings right now." });
      return;
    }
    if (provider.verificationStatus !== "approved") {
      res.status(400).json({ error: "This provider has not been verified yet and cannot accept bookings." });
      return;
    }

    const providerBlock = await getProviderActiveWorkBlock(provider.id, { slot });
    if (providerBlock.blocked) {
      res.status(409).json(activeWorkHttpPayload(providerBlock));
      return;
    }

    // visitCharge: customer-specified travelling charge takes priority; else category; else Rs. 500 default
    const categorySlug = typeof req.body.categorySlug === "string" ? req.body.categorySlug.trim() : null;
    let visitCharge = 500;
    if (bodyVisitCharge != null && bodyVisitCharge >= 0) {
      // Customer explicitly set travelling charge at booking time
      visitCharge = bodyVisitCharge;
    } else if (categorySlug) {
      const category = await db.query.serviceCategoriesTable.findFirst({
        where: eq(serviceCategoriesTable.slug, categorySlug),
        columns: { visitCharge: true },
      });
      visitCharge = Number(category?.visitCharge ?? 500);
    }

    let categorySuggestedRate: number | null = null;
    if (categorySlug) {
      const categoryForRate = await db.query.serviceCategoriesTable.findFirst({
        where: eq(serviceCategoriesTable.slug, categorySlug),
        columns: { minHourlyRate: true, maxHourlyRate: true, visitCharge: true },
      });
      const minRate = Number((categoryForRate as any)?.minHourlyRate || 0);
      const maxRate = Number((categoryForRate as any)?.maxHourlyRate || 0);
      if (minRate > 0 && maxRate > 0) categorySuggestedRate = Math.round((minRate + maxRate) / 2);
      else if (minRate > 0) categorySuggestedRate = minRate;
      else if (maxRate > 0) categorySuggestedRate = maxRate;
    }
    const parsedPrice = bodyPrice ?? provider.ratePerHour ?? categorySuggestedRate ?? null;
    const parsedCustomerLat = parsedPickedLat;
    const parsedCustomerLng = parsedPickedLng;

    const normalizedPromoCode = normalizePromoCode(promoCode);
    let promoSnapshot: {
      id: string;
      code: string;
      discountType: string;
      discountValue: number;
      minBookingValue: number | null;
      maxDiscountAmount: number | null;
    } | null = null;

    if (normalizedPromoCode) {
      const promo = await db.query.promotionsTable.findFirst({
        where: eq(promotionsTable.code, normalizedPromoCode),
      });
      const now = new Date();

      if (!promo || !promo.isActive) {
        throw new PromoBookingError(404, "Invalid or expired promo code", "PROMO_NOT_AVAILABLE");
      }
      if (!promoAudienceAllows(promo.audience, req.user!.role)) {
        throw new PromoBookingError(403, "This promo is unavailable for your account type", "PROMO_AUDIENCE_MISMATCH");
      }
      if (promo.validFrom && promo.validFrom > now) {
        throw new PromoBookingError(400, "This promo is not active yet", "PROMO_NOT_STARTED");
      }
      if (promo.validUntil && promo.validUntil < now) {
        throw new PromoBookingError(400, "This promo has expired", "PROMO_EXPIRED");
      }
      if (promo.maxUses != null && Number(promo.usedCount || 0) >= promo.maxUses) {
        throw new PromoBookingError(409, "This promo has reached its usage limit", "PROMO_USAGE_LIMIT");
      }
      if (
        !["fixed", "percentage"].includes(promo.discountType) ||
        !Number.isFinite(Number(promo.discountValue)) ||
        Number(promo.discountValue) <= 0 ||
        (promo.discountType === "percentage" && Number(promo.discountValue) > 100)
      ) {
        throw new PromoBookingError(409, "This promo is misconfigured. Please choose another offer.", "PROMO_INVALID_CONFIGURATION");
      }

      promoSnapshot = {
        id: promo.id,
        code: promo.code,
        discountType: promo.discountType,
        discountValue: Number(promo.discountValue),
        minBookingValue: promo.minBookingValue,
        maxDiscountAmount: promo.maxDiscountAmount,
      };
    }

    const bookingCreatedAt = new Date();
    const booking = {
      id: generateId(),
      publicId: generatePublicId(),
      clientRequestId: normalizedClientRequestId,
      customerId: userId,
      customerName: customer.name,
      customerPhone: customer.phone,
      providerId,
      providerName: provider.name,
      providerPhone: provider.phone,
      service,
      serviceIcon: serviceIcon || "tool",
      description: description || null,
      attachment: normalizedAttachment,
      videoUrl: normalizedVideoUrl,
      ...locationColumns(canonicalLocation),
      scheduledDate: String(scheduledDate),
      scheduledTime: String(scheduledTime),
      status: "pending",
      price: parsedPrice,
      commissionAmount: 0,
      providerAmount: parsedPrice ?? 0,
      commissionRate: 0,
      visitCharge,
      // Snapshot the agreed hourly amount. Future provider profile changes must not alter this job.
      ratePerHour: parsedPrice,
      categorySlug: categorySlug || null,
      promotionId: promoSnapshot?.id || null,
      promoCode: promoSnapshot?.code || null,
      promoDiscountType: promoSnapshot?.discountType || null,
      promoDiscountValue: promoSnapshot?.discountValue || null,
      promoMinBookingValue: promoSnapshot?.minBookingValue ?? null,
      promoMaxDiscountAmount: promoSnapshot?.maxDiscountAmount ?? null,
      promoUsageReservedAt: promoSnapshot ? bookingCreatedAt : null,
      promoUsageReleasedAt: null,
      pickedLat: parsedPickedLat,
      pickedLng: parsedPickedLng,
      customerLat: parsedCustomerLat,
      customerLng: parsedCustomerLng,
      providerLat: null,
      providerLng: null,
      providerAccuracy: null,
      providerUpdatedAt: null,
      providerArrivedAt: null,
      createdAt: bookingCreatedAt,
      updatedAt: bookingCreatedAt,
    };

    const createResult = await db.transaction(async (tx) => {
      // Serialize booking creation per customer, including concurrent retries.
      for (const subjectId of [...new Set([userId, providerId])].sort()) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`active-work:${subjectId}`}, 0))`);
      }
      const retry = await tx.query.bookingsTable.findFirst({
        where: and(eq(bookingsTable.customerId, userId), eq(bookingsTable.clientRequestId, normalizedClientRequestId)),
      });
      if (retry) return { booking: retry, duplicate: true as const };

      const currentCustomerBlock = await getCustomerActiveWorkBlock(userId, tx);
      if (currentCustomerBlock.blocked) {
        throw new PromoBookingError(409, currentCustomerBlock.message || "Customer already has active work", currentCustomerBlock.code || "ACTIVE_WORK_BLOCKED");
      }
      const currentProviderBlock = await getProviderActiveWorkBlock(providerId, { slot }, tx);
      if (currentProviderBlock.blocked) {
        throw new PromoBookingError(409, currentProviderBlock.message || "Provider already has active work", currentProviderBlock.code || "ACTIVE_WORK_BLOCKED");
      }
      const [dailyCount] = await tx.select({ count: sql<number>`count(*)::int` })
        .from(bookingsTable).where(and(
          eq(bookingsTable.customerId, userId),
          not(eq(bookingsTable.status, "cancelled")),
          gte(bookingsTable.createdAt, todayStart),
          lt(bookingsTable.createdAt, tomorrowStart),
        ));
      if (Number(dailyCount?.count || 0) >= settings.maxBookingsPerDay) {
        throw new PromoBookingError(429, `You can only create ${settings.maxBookingsPerDay} booking(s) per day.`, "BOOKING_DAILY_LIMIT");
      }
      const [insertedBooking] = await tx.insert(bookingsTable)
        .values(booking)
        .onConflictDoNothing()
        .returning();

      if (!insertedBooking) {
        const duplicateBooking = await tx.query.bookingsTable.findFirst({
          where: and(
            eq(bookingsTable.customerId, userId),
            eq(bookingsTable.clientRequestId, normalizedClientRequestId),
          ),
        });
        return duplicateBooking
          ? { booking: duplicateBooking, duplicate: true as const }
          : { booking: null, duplicate: false as const };
      }

      if (promoSnapshot) {
        const [lockedPromo] = await tx.select({
          audience: promotionsTable.audience, once: promotionsTable.oneUsePerUser,
          min: promotionsTable.minBookingValue, cap: promotionsTable.maxDiscountAmount,
        })
          .from(promotionsTable).where(eq(promotionsTable.id, promoSnapshot.id)).for("update");
        if (!lockedPromo || !promoAudienceAllows(lockedPromo.audience, req.user!.role)) {
          throw new PromoBookingError(403, "This promo is unavailable for your account type", "PROMO_AUDIENCE_MISMATCH");
        }
        if (lockedPromo.min !== promoSnapshot.minBookingValue || lockedPromo.cap !== promoSnapshot.maxDiscountAmount) {
          throw new PromoBookingError(409, "The promo terms changed. Please apply the code again.", "PROMO_TERMS_CHANGED");
        }
        if (lockedPromo.once && await hasPromoBookingRedemption(tx, promoSnapshot.id, userId, insertedBooking.id)) {
          throw new PromoBookingError(409, "You have already used this promo code", "PROMO_ALREADY_USED");
        }
        const [reservedPromo] = await tx.update(promotionsTable)
          .set({
            usedCount: sql`${promotionsTable.usedCount} + 1`,
            updatedAt: bookingCreatedAt,
          })
          .where(and(
            eq(promotionsTable.id, promoSnapshot.id),
            eq(promotionsTable.code, promoSnapshot.code),
            eq(promotionsTable.discountType, promoSnapshot.discountType),
            eq(promotionsTable.discountValue, promoSnapshot.discountValue),
            eq(promotionsTable.isActive, true),
            or(isNull(promotionsTable.validFrom), lte(promotionsTable.validFrom, bookingCreatedAt)),
            or(isNull(promotionsTable.validUntil), gte(promotionsTable.validUntil, bookingCreatedAt)),
            or(
              isNull(promotionsTable.maxUses),
              sql`${promotionsTable.usedCount} < ${promotionsTable.maxUses}`,
            ),
          ))
          .returning({ id: promotionsTable.id });

        if (!reservedPromo) {
          throw new PromoBookingError(
            409,
            "This promo became unavailable while the booking was being created. Please choose another offer.",
            "PROMO_RESERVATION_CONFLICT",
          );
        }
      }

      const adminNotice = await persistAdminNotification(tx, { title: "New booking", message: "A customer created a booking request.", type: "booking", link: `/admin/bookings/${insertedBooking.id}` }, `booking:${insertedBooking.id}`);
      return { booking: insertedBooking, duplicate: false as const, adminNotice };
    });

    if (!createResult.booking) {
      res.status(409).json({ error: "This booking request could not be created. Please refresh and try again." });
      return;
    }
    if (createResult.duplicate) {
      res.json({
        booking: sanitizeBookingForViewer(createResult.booking as any, role, userId),
        duplicate: true,
      });
      return;
    }

    const createdBooking = createResult.booking;

    emitToUser(providerId, "booking:new", { booking: sanitizeBookingForViewer(createdBooking, "provider", providerId) });
    emitToUser(userId, "booking:updated", { booking: sanitizeBookingForViewer(createdBooking, "customer", userId) });
    // Broadcast to all admin sockets so the live admin dashboard updates without polling.
    publishAdminNotification("adminNotice" in createResult ? createResult.adminNotice : undefined);
    notifyUser({
      userId: providerId,
      title: "New booking request",
      body: `${customer.name} requested ${createdBooking.service}`,
      type: "booking",
      link: `/jobs/${createdBooking.id}`,
      data: { bookingId: createdBooking.id, customerId: userId },
    
      email: { category: "booking" },
    }).catch(() => undefined);

    void recordUserEvent({
      actorId: userId,
      actorName: customer.name,
      actorRole: role,
      action: "booking.created",
      target: "booking",
      targetId: createdBooking.id,
      details: {
        providerId,
        service: createdBooking.service,
        price: createdBooking.price ?? null,
        scheduledDate: createdBooking.scheduledDate ?? null,
        scheduledTime: createdBooking.scheduledTime ?? null,
      },
      ip: req.ip ?? null,
    });

    res.json({ booking: sanitizeBookingForViewer(createdBooking as any, role, userId), duplicate: false });
  } catch (e) {
    if (e instanceof PromoBookingError) {
      res.status(e.status).json({ error: e.message, code: e.code });
      return;
    }
    if (e instanceof LocationIntegrityError) {
      res.status(e.status).json({ error: e.message, code: e.code });
      return;
    }
    logger.error({ err: e }, "booking create error");
    res.status(500).json({ error: "Failed to create booking" });
  }
});

router.patch("/:id/status", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (req.user!.role === "admin" && !hasAdminPermission(req.user!, "bookings.write")) {
      return void res.status(403).json({ error: "Access denied", code: "PERMISSION_REQUIRED" });
    }

    const { status } = req.body as { status: AllowedStatus };
    const userId = req.user!.userId;
    const role = req.user!.role;

    if (!isAllowedStatus(status)) {
      res.status(400).json({ error: "Invalid booking status" });
      return;
    }

    const existing = await getBookingOr404(req.params.id as string, res);
    if (!existing) return;

    const isCustomerOwner = existing.customerId === userId;
    const isProviderOwner = existing.providerId === userId;

    if (role !== "admin" && !isCustomerOwner && !isProviderOwner) {
      res.status(403).json({ error: "You can only update your own bookings" });
      return;
    }

    if (status === "accepted") {
      if (role !== "provider" || !isProviderOwner) {
        res.status(403).json({ error: "Only the assigned provider can accept this booking" });
        return;
      }
      const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, existing.providerId) });
      if (!provider || provider.isBlocked || provider.isDeactivated) {
        res.status(400).json({ error: provider?.blockedReason || "Provider cannot accept jobs right now" });
        return;
      }
      if (provider.verificationStatus !== "approved") {
        res.status(403).json({ error: "Your account must be verified before you can accept jobs." });
        return;
      }
      const providerBlock = await getProviderActiveWorkBlock(existing.providerId, { excludeBookingId: existing.id, slot: existing });
      if (providerBlock.blocked) {
        res.status(409).json(activeWorkHttpPayload(providerBlock));
        return;
      }
    }

    if (["in_progress", "completed"].includes(status) && role !== "admin") {
      res.status(400).json({ error: "Use the secure PIN verification actions to start or complete a booking" });
      return;
    }

    // Enforce cancellation window — customers cannot cancel too close to scheduled time (admin can always override)
    if (status === "cancelled" && role === "customer" && isCustomerOwner) {
      const cancSettings = await getPlatformSettings();
      if (cancSettings.bookingCancellationWindowHours > 0 && existing.scheduledDate && existing.scheduledTime) {
        const scheduledDT = parseScheduledDateTime(existing.scheduledDate, existing.scheduledTime);
        if (scheduledDT) {
          const windowMs = cancSettings.bookingCancellationWindowHours * 60 * 60 * 1000;
          if (scheduledDT.getTime() - Date.now() < windowMs) {
            res.status(400).json({ error: `Bookings cannot be cancelled within ${cancSettings.bookingCancellationWindowHours} hour(s) of the scheduled time. Please contact support.` });
            return;
          }
        }
      }
    }

    // Strict state-machine enforcement (admins can override).
    if (role !== "admin" && !canTransitionBookingStatus(existing.status, status)) {
      res.status(400).json({
        error: `Invalid transition: '${existing.status}' → '${status}'`,
      });
      return;
    }

    // NOTE: `price` is intentionally NOT mutable on /:id/status. Price changes
    // belong in the negotiation/counter-offer flow; allowing arbitrary price
    // updates here let either party silently overwrite the agreed amount.
    const transitionAt = new Date();
    const updates: Record<string, unknown> = { status, updatedAt: transitionAt };
    if (status === "accepted") {
      updates.startPin = existing.startPin || generatePin();
      if (!existing.startPinExpiresAt || isPinExpired(existing.startPinExpiresAt)) {
        updates.startPinExpiresAt = pinExpiry();
      }
    }

    // Optimistic concurrency guard: update only if the status still matches
    // the value we validated above. This prevents two simultaneous requests
    // from silently overwriting one another after both read the same booking.
    const updated = await db.transaction(async (tx) => {
      if (status === "accepted") {
        await lockActiveWorkSubjects(tx, existing.providerId);
        await assertBookingProviderCanAccept(tx, existing);
      }
      const [row] = await tx.update(bookingsTable)
        .set(updates)
        .where(and(
          eq(bookingsTable.id, req.params.id as string),
          eq(bookingsTable.status, existing.status),
          eq(bookingsTable.providerId, existing.providerId),
        ))
        .returning();

      if (row && status === "cancelled" && existing.status !== "completed" && row.promoUsageReservedAt && !row.promoUsageReleasedAt) {
        await releaseBookingPromotion(tx, row.id, transitionAt);
        return { ...row, promoUsageReleasedAt: transitionAt };
      }

      return row;
    });

    if (!updated) {
      res.status(409).json({
        error: "This booking changed while your request was being processed. Please refresh and try again.",
        code: "BOOKING_STATUS_CONFLICT",
      });
      return;
    }

    if (updated) {
      const eventName: EventName =
        status === "cancelled" ? "booking:cancelled" : "booking:status";
      broadcastBookingUpdate(updated, eventName, { status });

      void recordUserEvent({
        actorId: userId,
        actorName: role === "customer" ? updated.customerName : updated.providerName,
        actorRole: role,
        action: "booking.status_changed",
        target: "booking",
        targetId: updated.id,
        details: { from: existing.status, to: status },
        ip: req.ip ?? null,
      });

      if (status === "accepted") {
        notifyUser({
          userId: updated.customerId,
          title: "Booking accepted",
          body: `${updated.providerName} accepted your ${updated.service} booking`,
          type: "booking",
          link: `/bookings/${updated.id}`,
          data: { bookingId: updated.id },
        
          email: { category: "booking" },
        }).catch(() => undefined);
      } else if (status === "cancelled") {
        const recipientId =
          isProviderOwner ? updated.customerId : updated.providerId;
        const actor = isProviderOwner ? updated.providerName : updated.customerName;
        notifyUser({
          userId: recipientId,
          title: "Booking cancelled",
          body: `${actor} cancelled the ${updated.service} booking`,
          type: "booking",
          link: `/bookings/${updated.id}`,
          data: { bookingId: updated.id },
        
          email: { category: "booking" },
        }).catch(() => undefined);
      }
    }

    res.json({ booking: sanitizeBookingForViewer(updated as any, req.user!.role, req.user!.userId) });
  } catch (e) {
    if (e instanceof PromoBookingError) { res.status(e.status).json({ error: e.message, code: e.code }); return; }
    logger.error({ err: e }, "booking status update error");
    res.status(500).json({ error: "Failed to update booking" });
  }
});

router.patch("/:id/live-location", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (process.env.ENABLE_LIVE_TRACKING !== "true") {
      res.status(410).json({
        error: "Live tracking is disabled. Athoo uses static job location, distance, and route preview to keep the app faster and reduce map costs.",
        code: "LIVE_TRACKING_DISABLED",
      });
      return;
    }
    const id = req.params.id as string;
    const userId = req.user!.userId;
    const role = req.user!.role;
    const { providerLat, providerLng, providerAccuracy = null } = req.body as any;

    if (role !== "provider") {
      res.status(403).json({ error: "Only providers can update live location" });
      return;
    }

    const parsedProviderLat = toNumber(providerLat);
    const parsedProviderLng = toNumber(providerLng);
    const parsedProviderAccuracy = toNumber(providerAccuracy);
    if (parsedProviderLat == null || parsedProviderLng == null) {
      res.status(400).json({ error: "providerLat and providerLng are required numbers" });
      return;
    }

    const existing = await getBookingOr404(id, res);
    if (!existing) return;
    if (existing.providerId !== userId) {
      res.status(403).json({ error: "You can only update your own booking location" });
      return;
    }

    await db.update(bookingsTable).set({
      providerLat: parsedProviderLat,
      providerLng: parsedProviderLng,
      providerAccuracy: parsedProviderAccuracy,
      providerUpdatedAt: new Date(),
      updatedAt: new Date(),
    }).where(eq(bookingsTable.id, id));

    const updated = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, id) });

    if (updated?.customerId) {
      emitToUser(updated.customerId, "booking:location", {
        bookingId: id,
        providerLat: parsedProviderLat,
        providerLng: parsedProviderLng,
        providerAccuracy: parsedProviderAccuracy,
        providerUpdatedAt: updated.providerUpdatedAt,
      });
    }

    res.json({ booking: sanitizeBookingForViewer(updated as any, req.user!.role, req.user!.userId) });
  } catch (e) {
    logger.error({ err: e }, "booking live location update error");
    res.status(500).json({ error: "Failed to update live location" });
  }
});

// The customer may explicitly correct the booked service pin before arrival.
// The selector is not a location tracking stream, and never follows the phone.
function sameJobPin(booking: Pick<typeof bookingsTable.$inferSelect, "pickedLat" | "pickedLng" | "customerLat" | "customerLng">) {
  return and(
    sql`${bookingsTable.pickedLat} IS NOT DISTINCT FROM ${booking.pickedLat}`,
    sql`${bookingsTable.pickedLng} IS NOT DISTINCT FROM ${booking.pickedLng}`,
    sql`${bookingsTable.customerLat} IS NOT DISTINCT FROM ${booking.customerLat}`,
    sql`${bookingsTable.customerLng} IS NOT DISTINCT FROM ${booking.customerLng}`,
  );
}

router.patch("/:id/customer-location", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = req.params.id as string;
    const userId = req.user!.userId;
    if (req.user!.role !== "customer") {
      res.status(403).json({ error: "Only customers can update job location" });
      return;
    }
    const { lat, lng, address, location } = req.body ?? {};
    const pin = jobCoordinatePair(lat, lng);
    if (!pin) {
      res.status(400).json({ error: "Valid latitude and longitude are required", code: "JOB_LOCATION_INVALID" });
      return;
    }
    const existing = await getBookingOr404(id, res);
    if (!existing) return;
    if (existing.customerId !== userId) {
      res.status(403).json({ error: "You can only update your own booking location" });
      return;
    }
    if (existing.providerArrivedAt || existing.jobStartedAt || existing.status === "in_progress") {
      res.status(409).json({ error: "Job location is locked after the provider arrives. Contact support if the address is unsafe or incorrect.", code: "JOB_LOCATION_LOCKED" });
      return;
    }
    if (!["pending", "accepted"].includes(existing.status)) {
      res.status(400).json({ error: "Cannot update location for a completed or cancelled booking" });
      return;
    }

    const updates: Partial<typeof bookingsTable.$inferInsert> = {
      pickedLat: pin.lat, pickedLng: pin.lng, customerLat: pin.lat, customerLng: pin.lng, updatedAt: new Date(),
    };
    if (location !== undefined) {
      if (!location || typeof location !== "object" || Array.isArray(location)) {
        res.status(400).json({ error: "Invalid service location" }); return;
      }
      const confirmed = parseCanonicalLocation({ ...location, address, formattedAddress: address, latitude: pin.lat, longitude: pin.lng });
      await assertLocationInActiveServiceArea(confirmed);
      Object.assign(updates, locationColumns(confirmed));
    } else if (address !== undefined && address !== null) {
      // Compatibility with older clients that sent only coordinates/address.
      if (typeof address !== "string" || address.trim().length > 300) {
        res.status(400).json({ error: "Invalid job address" }); return;
      }
      if (address.trim()) updates.address = address.trim();
    }
    const [updated] = await db.update(bookingsTable).set(updates).where(and(
      eq(bookingsTable.id, id), eq(bookingsTable.customerId, userId),
      inArray(bookingsTable.status, ["pending", "accepted"]),
      isNull(bookingsTable.providerArrivedAt), isNull(bookingsTable.jobStartedAt),
      sameJobPin(existing),
      eq(bookingsTable.address, existing.address),
    )).returning();
    if (!updated) {
      res.status(409).json({ error: "The booking location or status changed. Refresh the booking before trying again.", code: "JOB_LOCATION_CHANGED" });
      return;
    }
    if (updated.providerId) {
      emitToUser(updated.providerId, "booking:location-updated", {
        bookingId: id, customerLat: updated.pickedLat, customerLng: updated.pickedLng, address: updated.address,
      });
    }
    broadcastBookingUpdate(updated);
    res.json({ booking: sanitizeBookingForViewer(updated, req.user!.role, userId) });
  } catch (e) {
    if (e instanceof LocationIntegrityError) { res.status(e.status).json({ error: e.message, code: e.code }); return; }
    logger.error({ err: e }, "booking customer location update error");
    res.status(500).json({ error: "Failed to update job location" });
  }
});

router.post("/:id/arrived", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const id = req.params.id as string;
    const booking = await getBookingOr404(id, res);
    if (!booking) return;
    const userId = req.user!.userId;
    const role = req.user!.role;
    if (role !== "provider" || booking.providerId !== userId) {
      res.status(403).json({ error: "Only the assigned provider can mark arrival" });
      return;
    }
    if (!["accepted", "in_progress"].includes(String(booking.status))) {
      res.status(400).json({ error: "Only accepted or in-progress bookings can be marked arrived" });
      return;
    }
    // A repeated request never moves an already verified arrival or requires
    // the customer to share their device's current location.
    if (booking.providerArrivedAt) {
      res.json({ booking: sanitizeBookingForViewer(booking, role, userId), duplicate: true });
      return;
    }
    const provider = jobCoordinatePair(req.body?.latitude ?? req.body?.providerLat, req.body?.longitude ?? req.body?.providerLng);
    const rawAccuracy = req.body?.accuracy ?? req.body?.providerAccuracy;
    const providerAccuracy = toNumber(rawAccuracy);
    const { radiusMeters, maxAccuracyMeters } = bookingArrivalPolicy(process.env.BOOKING_ARRIVAL_RADIUS_KM, process.env.BOOKING_ARRIVAL_MAX_ACCURACY_METERS);
    const arrivalRadiusKm = radiusMeters / 1000;
    if (!provider) {
      res.status(400).json({ error: "A valid, fresh provider GPS location is required to mark arrival", code: "ARRIVAL_LOCATION_REQUIRED" });
      return;
    }
    if (providerAccuracy == null || providerAccuracy < 0 || providerAccuracy > maxAccuracyMeters) {
      res.status(409).json({ error: "GPS accuracy is missing or too low. Enable precise location and retry near the booked service address.", code: "ARRIVAL_LOCATION_INACCURATE" });
      return;
    }
    const site = bookingJobSite(booking);
    if (!site) {
      res.status(409).json({ error: "The booking has no saved service pin. Ask the customer to confirm the booked address or contact support.", code: "JOB_LOCATION_REQUIRED" });
      return;
    }
    const arrivalDistanceKm = haversineKm(provider.lat, provider.lng, site.lat, site.lng);
    if (!Number.isFinite(arrivalDistanceKm) || arrivalDistanceKm > arrivalRadiusKm) {
      res.status(409).json({
        error: `Mark arrival within ${radiusMeters} meters of the booked service location. You are about ${Math.round(arrivalDistanceKm * 1000)} meters away.`,
        code: "OUTSIDE_ARRIVAL_RADIUS",
        distanceKm: Math.round(arrivalDistanceKm * 1000) / 1000,
        allowedRadiusKm: arrivalRadiusKm,
        distanceMeters: Math.round(arrivalDistanceKm * 1000),
        allowedRadiusMeters: radiusMeters,
      });
      return;
    }

    const [updated] = await db.update(bookingsTable)
      .set({
        providerArrivedAt: new Date(), providerLat: provider.lat, providerLng: provider.lng,
        providerAccuracy, providerUpdatedAt: new Date(), updatedAt: new Date(),
      })
      .where(and(
        eq(bookingsTable.id, id), eq(bookingsTable.providerId, userId),
        isNull(bookingsTable.providerArrivedAt),
        inArray(bookingsTable.status, ["accepted", "in_progress"]),
        sameJobPin(booking),
      ))
      .returning();

    if (!updated) {
      const current = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, id) });
      if (current?.providerId === userId && current.providerArrivedAt && ["accepted", "in_progress"].includes(current.status)) {
        res.json({ booking: sanitizeBookingForViewer(current, role, userId), duplicate: true });
      } else {
        res.status(409).json({ error: "The booked location or status changed. Refresh the booking and verify arrival again.", code: "JOB_LOCATION_CHANGED" });
      }
      return;
    }
    broadcastBookingUpdate(updated, "booking:arrived");
    notifyUser({
      userId: updated.customerId, title: "Provider arrived",
      body: `${updated.providerName} has arrived at the booked service location`,
      type: "booking", link: `/bookings/${updated.id}`, data: { bookingId: updated.id },
      email: { category: "booking" },
    }).catch(() => undefined);
    res.json({ booking: sanitizeBookingForViewer(updated, role, userId), duplicate: false });
  } catch (e) {
    logger.error({ err: e }, "booking arrived error");
    res.status(500).json({ error: "Failed to mark provider arrival" });
  }
});

router.post("/:id/generate-start-pin", requireAuth, bookingPinGenerateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const booking = await getBookingOr404(req.params.id as string, res);
    if (!booking) return;
    const userId = req.user!.userId;
    const role = req.user!.role;
    // Provider asks for / regenerates the PIN; customer can only view it via the booking record.
    if (booking.providerId !== userId) {
      res.status(403).json({ error: "Only the assigned provider can prepare a start PIN" });
      return;
    }
    if (booking.status !== "accepted") {
      res.status(400).json({ error: "Start PIN can only be prepared for accepted bookings" });
      return;
    }

    // Regenerate PIN if missing or expired; otherwise just refresh the expiry window.
    const force = (req.body as any)?.regenerate === true;
    const expired = isPinExpired(booking.startPinExpiresAt);
    const pin = (force || !booking.startPin || expired) ? generatePin() : booking.startPin;
    const [updated] = await db.update(bookingsTable).set({
      startPin: pin,
      startPinExpiresAt: pinExpiry(),
      updatedAt: new Date(),
    }).where(and(
      eq(bookingsTable.id, req.params.id as string),
      eq(bookingsTable.providerId, userId),
      eq(bookingsTable.status, "accepted"),
    )).returning();
    if (!updated) {
      res.status(409).json({ error: "Booking state changed. Please refresh and try again." });
      return;
    }
    if (updated) {
      // Push fresh booking (with new PIN visible) to the customer in real time.
      broadcastBookingUpdate(updated, "booking:updated");
    }
    // NEVER include the raw PIN in the provider-facing response — sanitize hides it.
    res.json({
      booking: sanitizeBookingForViewer(updated as any, role, userId),
      pinPrepared: true,
      expiresAt: updated?.startPinExpiresAt,
    });
  } catch (e) {
    logger.error({ err: e }, "generate-start-pin error");
    res.status(500).json({ error: "Failed to prepare start PIN" });
  }
});

router.post("/:id/verify-start-pin", requireAuth, bookingPinVerifyLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const { pin } = req.body as { pin: string };
    const userId = req.user!.userId;
    const booking = await getBookingOr404(req.params.id as string, res);
    if (!booking) return;
    if (booking.providerId !== userId) {
      res.status(403).json({ error: "Only the assigned provider can verify the start PIN" });
      return;
    }
    if (booking.status !== "accepted") {
      res.status(400).json({ error: "Only accepted bookings can be started" });
      return;
    }
    if (!booking.providerArrivedAt) {
      res.status(409).json({ error: "Verify arrival at the booked service location before starting the job.", code: "ARRIVAL_REQUIRED" });
      return;
    }
    if (!booking.startPin) {
      res.status(400).json({ error: "No active PIN. Tap 'Generate PIN' to ask the customer for a new code." });
      return;
    }
    if (isPinExpired(booking.startPinExpiresAt)) {
      res.status(400).json({ error: "This PIN has expired. Generate a new one." });
      return;
    }
    if (booking.startPin !== String(pin || "").trim()) {
      res.status(400).json({ error: "Incorrect PIN. Ask customer for the 4-digit code shown in their app." });
      return;
    }

    const startedBooking = await db.transaction(async tx => {
      await lockActiveWorkSubjects(tx, booking.providerId);
      const currentJob = await tx.query.bookingsTable.findFirst({
        columns: { id: true },
        where: and(eq(bookingsTable.providerId, booking.providerId), inArray(bookingsTable.status, ["started", "in_progress"])),
      });
      if (currentJob) return undefined;
      const provider = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, booking.providerId) });
      if (!provider || provider.isBlocked || provider.isDeactivated ||
          Number(provider.pendingCommission) >= providerCommissionLimit(provider, await getPlatformSettings({ fresh: true, reader: tx }))) return undefined;
      const [started] = await tx.update(bookingsTable)
        .set({
          status: "in_progress",
          jobStartedAt: new Date(),
          startPin: null,
          startPinExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(and(
          eq(bookingsTable.id, req.params.id as string),
          eq(bookingsTable.status, "accepted"),
          eq(bookingsTable.providerId, userId),
          sql`${bookingsTable.providerArrivedAt} IS NOT NULL`,
          eq(bookingsTable.startPin, String(pin || "").trim()),
          gte(bookingsTable.startPinExpiresAt, new Date()),
        ))
        .returning();
      return started;
    });
    if (!startedBooking) {
      res.status(409).json({
        error: "This booking was already started or the PIN changed. Please refresh and try again.",
        code: "BOOKING_START_CONFLICT",
      });
      return;
    }
    const updated = startedBooking;

    if (updated) {
      broadcastBookingUpdate(updated, "booking:started");

      void recordUserEvent({
        actorId: userId,
        actorName: updated.providerName,
        actorRole: req.user!.role,
        action: "booking.job_started",
        target: "booking",
        targetId: updated.id,
        details: { customerId: updated.customerId },
        ip: req.ip ?? null,
      });
      notifyUser({
        userId: updated.customerId,
        title: "Job started",
        body: `${updated.providerName} started your ${updated.service} job`,
        type: "booking",
        link: `/bookings/${updated.id}`,
        data: { bookingId: updated.id },
      
        email: { category: "booking" },
      }).catch(() => undefined);
    }

    res.json({ booking: sanitizeBookingForViewer(updated as any, req.user!.role, req.user!.userId) });
  } catch (e) {
    logger.error({ err: e }, "verify-start-pin error");
    res.status(500).json({ error: "Failed to verify start PIN" });
  }
});

router.post("/:id/generate-complete-pin", requireAuth, bookingPinGenerateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const booking = await getBookingOr404(req.params.id as string, res);
    if (!booking) return;
    const userId = req.user!.userId;
    const role = req.user!.role;
    if (booking.providerId !== userId) {
      res.status(403).json({ error: "Only the assigned provider can generate a completion PIN" });
      return;
    }
    if (booking.status !== "in_progress") {
      res.status(400).json({ error: "Completion PIN can only be generated for in-progress bookings" });
      return;
    }

    // Always cycle a fresh PIN on regenerate; reuse a still-valid one otherwise.
    const force = (req.body as any)?.regenerate === true;
    const expired = isPinExpired(booking.completePinExpiresAt);
    const pin = (force || !booking.completePin || expired) ? generatePin() : booking.completePin;
    const [updated] = await db.update(bookingsTable).set({
      completePin: pin,
      completePinExpiresAt: pinExpiry(),
      updatedAt: new Date(),
    }).where(and(
      eq(bookingsTable.id, req.params.id as string),
      eq(bookingsTable.providerId, userId),
      eq(bookingsTable.status, "in_progress"),
    )).returning();
    if (!updated) {
      res.status(409).json({ error: "Booking state changed. Please refresh and try again." });
      return;
    }
    if (updated) {
      // Broadcast so the customer's screen updates with the in-app PIN immediately.
      broadcastBookingUpdate(updated, "booking:updated");
    }
    // NEVER include the raw PIN in the provider-facing response — it must come from the customer.
    res.json({
      booking: sanitizeBookingForViewer(updated as any, role, userId),
      pinPrepared: true,
      expiresAt: updated?.completePinExpiresAt,
    });
  } catch (e) {
    logger.error({ err: e }, "generate-complete-pin error");
    res.status(500).json({ error: "Failed to generate complete PIN" });
  }
});

router.post("/:id/verify-complete-pin", requireAuth, bookingPinVerifyLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const { pin } = req.body as { pin: string };
    const userId = req.user!.userId;
    const booking = await getBookingOr404(req.params.id as string, res);
    if (!booking) return;
    if (booking.providerId !== userId) {
      res.status(403).json({ error: "Only the assigned provider can verify the completion PIN" });
      return;
    }
    if (booking.status !== "in_progress") {
      res.status(400).json({ error: "Only in-progress bookings can be completed" });
      return;
    }
    if (!booking.completePin) {
      res.status(400).json({ error: "No active PIN. Tap 'Generate PIN' so the customer can read out a fresh code." });
      return;
    }
    if (isPinExpired(booking.completePinExpiresAt)) {
      res.status(400).json({ error: "This PIN has expired. Generate a new one." });
      return;
    }
    if (booking.completePin !== String(pin || "").trim()) {
      res.status(400).json({ error: "Incorrect PIN. Ask customer for the 4-digit code shown in their app." });
      return;
    }

    const completion = await completeBookingWithInvoice({
      bookingId: req.params.id as string,
      providerId: userId,
      completionPin: String(pin || "").trim(),
    });
    if (!("booking" in completion)) {
      const code = "code" in completion ? completion.code : undefined;
      res.status(completion.status).json({ error: completion.error, ...(code ? { code } : {}) });
      return;
    }
    const updated = completion.booking;

    if (updated) {
      broadcastBookingUpdate(updated, "booking:completed");

      void recordUserEvent({
        actorId: userId,
        actorName: updated.providerName,
        actorRole: req.user!.role,
        action: "booking.job_completed",
        target: "booking",
        targetId: updated.id,
        details: { customerId: updated.customerId, price: updated.price ?? null },
        ip: req.ip ?? null,
      });
      notifyUser({
        userId: updated.customerId,
        title: "Job completed",
        body: `Please rate your ${updated.service} experience with ${updated.providerName}`,
        type: "booking",
        link: `/bookings/${updated.id}`,
        data: { bookingId: updated.id },
      
        email: { category: "booking" },
      }).catch(() => undefined);
    }

    res.json({ booking: sanitizeBookingForViewer(updated as any, req.user!.role, req.user!.userId) });
  } catch (e) {
    logger.error({ err: e }, "verify-complete-pin error");
    res.status(500).json({ error: "Failed to verify complete PIN" });
  }
});

// ─── Mark as Paid (customer confirms cash handed to provider) ─────────────────
router.post("/:id/mark-paid", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const booking = await getBookingOr404(req.params.id as string, res);
    if (!booking) return;
    if (booking.customerId !== userId) {
      res.status(403).json({ error: "Only the customer can mark payment as paid" });
      return;
    }
    if (booking.status !== "completed") {
      res.status(400).json({ error: "Only completed bookings can be marked as paid" });
      return;
    }
    if (["paid", "received"].includes(String(booking.paymentStatus))) {
      res.json({ booking: sanitizeBookingForViewer(booking as any, req.user!.role, req.user!.userId), duplicate: true });
      return;
    }
    const updated = await db.transaction(async (tx) => {
      const [changed] = await tx.update(bookingsTable)
        .set({ paymentStatus: "paid", paidAt: new Date(), updatedAt: new Date() })
        .where(and(eq(bookingsTable.id, req.params.id as string), eq(bookingsTable.customerId, userId), eq(bookingsTable.status, "completed"), eq(bookingsTable.paymentStatus, "pending")))
        .returning();
      if (!changed) return null;
      await tx.update(invoicesTable).set({ status: "paid", updatedAt: new Date() }).where(eq(invoicesTable.bookingId, changed.id));
      return changed;
    });
    if (!updated) {
      const current = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, booking.id) });
      if (current && ["paid", "received"].includes(String(current.paymentStatus))) {
        res.json({ booking: sanitizeBookingForViewer(current as any, req.user!.role, userId), duplicate: true });
        return;
      }
      res.status(409).json({ error: "Payment state changed on another device" });
      return;
    }
    if (updated) {
      const paidAmount = Math.max(0, Number(updated.price || 0) + Number(updated.visitCharge || 0) - updated.customerDiscountAmount);
      notifyUser({
        userId: updated.providerId,
        title: "Payment Confirmed",
        body: `${updated.customerName} confirmed cash payment of Rs. ${paidAmount} for ${updated.service}.`,
        type: "booking",
        link: `/bookings/${updated.id}`,
        data: { bookingId: updated.id },
      
        email: { category: "booking" },
      }).catch(() => undefined);
      broadcastBookingUpdate(updated, "booking:updated");

      void recordUserEvent({
        actorId: userId,
        actorName: updated.customerName,
        actorRole: req.user!.role,
        action: "booking.marked_paid",
        target: "booking",
        targetId: updated.id,
        details: { providerId: updated.providerId, amount: paidAmount },
        ip: req.ip ?? null,
      });
    }
    res.json({ booking: sanitizeBookingForViewer(updated as any, req.user!.role, req.user!.userId), duplicate: false });
  } catch (e) {
    logger.error({ err: e }, "mark-paid error");
    res.status(500).json({ error: "Failed to mark booking as paid" });
  }
});

// ─── Mark as Received (provider confirms cash received from customer) ─────────
router.post("/:id/mark-received", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const booking = await getBookingOr404(req.params.id as string, res);
    if (!booking) return;
    if (booking.providerId !== userId) {
      res.status(403).json({ error: "Only the provider can mark payment as received" });
      return;
    }
    if (booking.status !== "completed") {
      res.status(400).json({ error: "Only completed bookings can be marked as received" });
      return;
    }
    if (booking.paymentStatus === "received") {
      res.json({ booking: sanitizeBookingForViewer(booking as any, req.user!.role, req.user!.userId), duplicate: true });
      return;
    }
    const updated = await db.transaction(async (tx) => {
      const [changed] = await tx.update(bookingsTable)
        .set({ paymentStatus: "received", receivedAt: new Date(), paidAt: sql`coalesce(${bookingsTable.paidAt}, now() AT TIME ZONE 'UTC')`, updatedAt: new Date() })
        .where(and(eq(bookingsTable.id, req.params.id as string), eq(bookingsTable.providerId, userId), eq(bookingsTable.status, "completed"), inArray(bookingsTable.paymentStatus, ["pending", "paid"])))
        .returning();
      if (!changed) return null;
      await tx.update(invoicesTable).set({ status: "paid", updatedAt: new Date() }).where(eq(invoicesTable.bookingId, changed.id));
      await tx.update(bookingPromoReimbursementsTable).set({ status: "payable", availableAt: changed.receivedAt })
        .where(and(eq(bookingPromoReimbursementsTable.bookingId, changed.id), eq(bookingPromoReimbursementsTable.status, "awaiting_receipt")));
      return changed;
    });
    if (!updated) {
      const current = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, booking.id) });
      if (current?.paymentStatus === "received") {
        res.json({ booking: sanitizeBookingForViewer(current as any, req.user!.role, userId), duplicate: true });
        return;
      }
      res.status(409).json({ error: "Payment state changed on another device" });
      return;
    }
    if (updated) {
      notifyUser({
        userId: updated.customerId,
        title: "Payment Received",
        body: `${updated.providerName} confirmed receiving cash payment for ${updated.service}.`,
        type: "booking",
        link: `/bookings/${updated.id}`,
        data: { bookingId: updated.id },
      
        email: { category: "booking" },
      }).catch(() => undefined);
      broadcastBookingUpdate(updated, "booking:updated");

      void recordUserEvent({
        actorId: userId,
        actorName: updated.providerName,
        actorRole: req.user!.role,
        action: "booking.payment_received",
        target: "booking",
        targetId: updated.id,
        details: { customerId: updated.customerId, amount: updated.price ?? null },
        ip: req.ip ?? null,
      });
    }
    res.json({ booking: sanitizeBookingForViewer(updated as any, req.user!.role, req.user!.userId), duplicate: false });
  } catch (e) {
    logger.error({ err: e }, "mark-received error");
    res.status(500).json({ error: "Failed to mark booking as received" });
  }
});

router.patch("/:id/rate", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const updated = await submitBookingReview({
      bookingId: req.params.id as string,
      customerId: req.user!.userId,
      rating: req.body?.rating,
      review: req.body?.review,
    });
    res.json({ booking: sanitizeBookingForViewer(updated as any, req.user!.role, req.user!.userId) });
  } catch (e) {
    if (e instanceof ReviewSubmissionError) {
      res.status(e.status).json({ error: e.message });
      return;
    }
    logger.error({ err: e }, "rate-booking error");
    res.status(500).json({ error: "Failed to rate booking" });
  }
});

// Provider counter-offer on a direct booking.
// Creates a negotiation with status="provider_counter" linked to the booking.
router.post("/:id/counter", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    if (req.user!.role !== "provider") {
      res.status(403).json({ error: "Only providers can submit a counter offer" });
      return;
    }
    const booking = await getBookingOr404(req.params.id as string, res);
    if (!booking) return;
    if (booking.providerId !== userId) {
      res.status(403).json({ error: "This booking was not assigned to you" });
      return;
    }
    if (booking.status !== "pending") {
      res.status(400).json({ error: "Counter offers can only be sent on pending bookings" });
      return;
    }
    const amount = boundedWholeAmount(req.body.amount, { min: 50, max: MAX_HOURLY_OFFER_PKR });
    if (amount === null) {
      res.status(400).json({ error: "A valid counter amount (minimum Rs. 50) is required" });
      return;
    }
    const message = typeof req.body.message === "string" ? req.body.message.trim() : "";

    // Validate provider eligibility before either auto-accepting or creating a counter.
    // This prevents the same-price shortcut from bypassing verification, blocking,
    // deactivation, or active-job restrictions.
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, userId) });
    if (!provider) {
      res.status(404).json({ error: "Provider not found" });
      return;
    }
    if (provider.isBlocked || provider.isDeactivated) {
      res.status(403).json({ error: provider.blockedReason || "Your account cannot send counter offers right now" });
      return;
    }
    if (provider.verificationStatus !== "approved") {
      res.status(403).json({ error: "Only verified providers can submit counter offers." });
      return;
    }
    const providerBlock = await getProviderActiveWorkBlock(userId, { excludeBookingId: booking.id, slot: booking });
    if (providerBlock.blocked) {
      res.status(409).json(activeWorkHttpPayload(providerBlock));
      return;
    }

    // If provider accepts the customer's same amount, do NOT create a second
    // customer-approval step. Mark booking accepted immediately.
    if ((booking.price ?? 0) > 0 && amount === booking.price) {
      const updates: Record<string, unknown> = {
        status: "accepted",
        startPin: booking.startPin || generatePin(),
        startPinExpiresAt: booking.startPinExpiresAt && !isPinExpired(booking.startPinExpiresAt) ? booking.startPinExpiresAt : pinExpiry(),
        updatedAt: new Date(),
      };
      const updated = await db.transaction(async (tx) => {
        await lockActiveWorkSubjects(tx, booking.providerId);
        await assertBookingProviderCanAccept(tx, booking);
        const [row] = await tx.update(bookingsTable)
          .set(updates)
          .where(and(eq(bookingsTable.id, booking.id), eq(bookingsTable.status, "pending"), eq(bookingsTable.providerId, booking.providerId)))
          .returning();
        return row;
      });
      if (!updated) {
        res.status(409).json({
          error: "This booking changed while your offer was being processed. Please refresh and try again.",
          code: "BOOKING_ACCEPT_CONFLICT",
        });
        return;
      }
      if (updated) {
        broadcastBookingUpdate(updated, "booking:accepted", { status: "accepted" });
        notifyUser({
          userId: updated.customerId,
          title: "Booking accepted",
          body: `${updated.providerName} accepted your ${updated.service} booking at Rs. ${amount.toLocaleString()}.`,
          type: "booking",
          link: `/bookings/${updated.id}`,
          data: { bookingId: updated.id },
        
          email: { category: "booking" },
        }).catch(() => undefined);
      }
      res.json({
        booking: sanitizeBookingForViewer(updated as any, req.user!.role, req.user!.userId),
        autoAccepted: true,
      });
      return;
    }

    const messages = [
      {
        id: crypto.randomUUID(),
        senderId: userId,
        senderName: provider.name,
        text: message || `I'd like to charge Rs. ${amount.toLocaleString()} for this job.`,
        timestamp: new Date().toISOString(),
      },
    ];
    const neg = await db.insert(negotiationsTable).values({
      id: crypto.randomUUID(),
      customerId: booking.customerId,
      customerName: booking.customerName,
      providerId: userId,
      providerName: provider.name,
      service: booking.service,
      customerOffer: booking.price ?? 0,
      providerCounter: amount,
      status: "provider_counter",
      bookingId: booking.id,
      address: booking.address,
      latitude: bookingJobSite(booking)?.lat ?? null,
      longitude: bookingJobSite(booking)?.lng ?? null,
      locationCity: booking.locationCity,
      locationArea: booking.locationArea,
      locationProvince: booking.locationProvince,
      locationCountryCode: booking.locationCountryCode,
      locationSource: booking.locationSource,
      locationAccuracy: booking.locationAccuracy,
      locationConfirmedAt: booking.locationConfirmedAt,
      locationVerifiedAt: booking.locationVerifiedAt,
      scheduledDate: booking.scheduledDate,
      scheduledTime: booking.scheduledTime,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000), // 5-min window
      messages,
    }).returning();
    const negotiation = neg[0];
    emitToUser(booking.customerId, "negotiation:new", { negotiation });
    notifyUser({
      userId: booking.customerId,
      title: "Provider Counter Offer",
      body: `${provider.name} proposed Rs. ${amount.toLocaleString()} for ${booking.service}.`,
      type: "booking",
      data: { bookingId: booking.id },
    
      email: { category: "booking" },
    });
    res.status(201).json({ negotiation });
  } catch (e) {
    if (e instanceof PromoBookingError) { res.status(e.status).json({ error: e.message, code: e.code }); return; }
    logger.error({ err: e }, "booking-counter error");
    res.status(500).json({ error: "Failed to submit counter offer" });
  }
});

export default router;
