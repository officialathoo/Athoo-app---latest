import { createAdminNotification } from "../lib/adminNotifications";
import { bookingWindowError } from "../domain/booking-schedule";
import { MAX_HOURLY_OFFER_PKR, MAX_TRAVEL_CHARGE_PKR } from "../domain/bookingAmounts";
import crypto from "crypto";
import { logger } from "../lib/logger";
import { Router } from "express";
import { db } from "@workspace/db";
import { negotiationsTable, usersTable, bookingsTable } from "@workspace/db/schema";
import { and, eq, or, inArray, lte, sql } from "drizzle-orm";
import { requireAuth, AuthRequest } from "../middlewares/auth";
import type { NegotiationMessage } from "@workspace/db/schema";
import { Response } from "express";
import { emitToUser, emitToRole } from "../lib/eventBus";
import { notifyUser } from "../lib/notifications";
import { getPlatformSettings } from "../lib/admin";
import { activeWorkHttpPayload, getCustomerActiveWorkBlock, getProviderActiveWorkBlock } from "../lib/businessRules";
import { providerScheduleAllows, providerWithinRadius } from "../lib/providerAvailability";
import { validateCleanOwnedUploadObjectPaths } from "../lib/verifiedUploads";
import { assertLocationInActiveServiceArea, LocationIntegrityError, parseCanonicalLocation } from "../lib/locationIntegrity";

const router = Router();

type NegotiationStatus =
  | "customer_offer"
  | "provider_counter"
  | "accepted"
  | "rejected";

function generateId(): string {
  return crypto.randomUUID();
}

function toAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function isClosed(status: string) {
  return status === "accepted" || status === "rejected";
}

// 10-minute window for each side to respond before the offer auto-expires.
const NEGOTIATION_TTL_MS = 10 * 60 * 1000; // 10 minutes
function nextDeadline(): Date {
  return new Date(Date.now() + NEGOTIATION_TTL_MS);
}
function isExpired(neg: { status: string; expiresAt: Date | null }): boolean {
  if (isClosed(neg.status)) return false;
  return !!neg.expiresAt && neg.expiresAt.getTime() <= Date.now();
}

// If a negotiation deadline has passed, lazily mark it rejected and
// fan out a `negotiation:expired` event so live UIs can hide the timer.
async function expireIfStale<T extends { id: string; status: string; expiresAt: Date | null; customerId: string; providerId: string; messages: unknown }>(
  neg: T
): Promise<T> {
  if (!isExpired(neg)) return neg;
  const msgs = Array.isArray(neg.messages) ? [...(neg.messages as NegotiationMessage[])] : [];
  msgs.push({
    id: generateId(),
    senderId: "system",
    senderName: "System",
    text: "Offer expired (no response in time)",
    timestamp: new Date().toISOString(),
  });
  const [claimed] = await db
    .update(negotiationsTable)
    .set({ status: "rejected", messages: msgs, updatedAt: new Date() })
    .where(and(
      eq(negotiationsTable.id, neg.id),
      inArray(negotiationsTable.status, ["customer_offer", "provider_counter"]),
      lte(negotiationsTable.expiresAt, new Date()),
    ))
    .returning();
  if (!claimed) {
    const current = await db.query.negotiationsTable.findFirst({ where: eq(negotiationsTable.id, neg.id) });
    return (current || neg) as T;
  }
  emitToUser(neg.customerId, "negotiation:expired", { negotiation: claimed });
  emitToUser(neg.providerId, "negotiation:expired", { negotiation: claimed });
  return claimed as T;
}

async function getNegotiationOr404(id: string, res: Response, userId: string) {
  const negotiation = await db.query.negotiationsTable.findFirst({
    where: eq(negotiationsTable.id, id),
  });

  if (!negotiation) {
    res.status(404).json({ error: "Negotiation not found" });
    return null;
  }

  if (negotiation.customerId !== userId && negotiation.providerId !== userId) {
    res.status(403).json({ error: "You can only access your own negotiations" });
    return null;
  }
  return await expireIfStale(negotiation);
}

router.get("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const rows = await db
      .select()
      .from(negotiationsTable)
      .where(
        or(
          eq(negotiationsTable.customerId, userId),
          eq(negotiationsTable.providerId, userId)
        )
      )
      .orderBy(negotiationsTable.createdAt);
    // Lazy-expire any stale offers so callers always see the true state.
    const negotiations = await Promise.all(rows.map((n) => expireIfStale(n)));
    res.json({ negotiations: negotiations.reverse() });
  } catch (e) {
    logger.error({ err: e }, "negotiations list error");
    res.status(500).json({ error: "Failed to load negotiations" });
  }
});

router.get("/:id", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const neg = await getNegotiationOr404(String(req.params.id), res, req.user!.userId);
    if (!neg) return;
    const userId = req.user!.userId;
    if (neg.customerId !== userId && neg.providerId !== userId) {
      res.status(403).json({ error: "You can only view your own negotiations" });
      return;
    }
    res.json({ negotiation: neg });
  } catch (e) {
    logger.error({ err: e }, "negotiation get error");
    res.status(500).json({ error: "Failed to load negotiation" });
  }
});

router.post("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const role = req.user!.role;
    if (role !== "customer") {
      res.status(403).json({ error: "Only customers can start negotiations" });
      return;
    }

    const { providerId, providerName, customerName, service, customerOffer, travellingCharge, address, latitude, longitude, scheduledDate, scheduledTime, clientRequestId, mediaUrls } = req.body;
    const amount = toAmount(customerOffer);
    const customerTravellingCharge = toAmount(travellingCharge) ?? 0;
    const requestId = typeof clientRequestId === "string" ? clientRequestId.trim() : "";
    if (!requestId || requestId.length > 120 || !/^[A-Za-z0-9._:-]+$/.test(requestId)) {
      res.status(400).json({ error: "A valid clientRequestId is required" });
      return;
    }
    if (!providerId || !service || !amount || amount < 100 || amount > MAX_HOURLY_OFFER_PKR) {
      res.status(400).json({ error: "Valid provider, service, and hourly offer are required" });
      return;
    }
    if ((travellingCharge != null && travellingCharge !== "" && toAmount(travellingCharge) === null) || customerTravellingCharge < 0 || customerTravellingCharge > MAX_TRAVEL_CHARGE_PKR) {
      res.status(400).json({ error: "Enter a valid travelling charge" });
      return;
    }
    const mediaValidation = await validateCleanOwnedUploadObjectPaths(mediaUrls, userId, { maxItems: 3, scopes: ["shared"] });
    if (!mediaValidation.ok) {
      res.status(400).json({ error: mediaValidation.error });
      return;
    }
    if (!address || !scheduledDate || !scheduledTime) {
      res.status(400).json({ error: "Location, date, and time are required for a negotiation offer" });
      return;
    }

    if (providerId === userId) {
      res.status(400).json({ error: "You cannot negotiate with yourself" });
      return;
    }

    const priorRequest = await db.query.negotiationsTable.findFirst({
      where: and(
        eq(negotiationsTable.customerId, userId),
        eq(negotiationsTable.clientRequestId, requestId),
      ),
    });
    if (priorRequest) {
      res.json({ negotiation: priorRequest, duplicate: true });
      return;
    }

    const customerBlock = await getCustomerActiveWorkBlock(userId);
    if (customerBlock.blocked) {
      res.status(409).json(activeWorkHttpPayload(customerBlock));
      return;
    }

    const provider = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, String(providerId)),
    });

    if (!provider || provider.role !== "provider") {
      res.status(400).json({ error: "Selected user is not a valid provider" });
      return;
    }
    if (provider.isDeactivated || provider.isBlocked) {
      res.status(400).json({ error: provider.blockedReason || "This provider is not available for negotiation right now." });
      return;
    }
    if (provider.verificationStatus !== "approved") {
      res.status(400).json({ error: "This provider has not been verified yet." });
      return;
    }
    if (!provider.isAvailable) {
      res.status(400).json({ error: "This provider is currently busy and cannot take new offers." });
      return;
    }
    const canonicalLocation = parseCanonicalLocation({ ...req.body, address, latitude, longitude });
    await assertLocationInActiveServiceArea(canonicalLocation);
    const customerLat = canonicalLocation.latitude;
    const customerLng = canonicalLocation.longitude;
    const radiusMatch = providerWithinRadius(provider, customerLat, customerLng);
    if (!radiusMatch.allowed) {
      res.status(400).json({ error: `This address is outside the provider's ${radiusMatch.radiusKm || 15} km service radius.` });
      return;
    }
    if (!(await providerScheduleAllows(provider.id, String(scheduledDate), String(scheduledTime)))) {
      res.status(400).json({ error: "This provider is not available during the selected schedule." });
      return;
    }

    const slot = { scheduledDate: String(scheduledDate), scheduledTime: String(scheduledTime) };
    const bookingError = bookingWindowError(slot, await getPlatformSettings({ fresh: true }));
    if (bookingError) return void res.status(400).json({ error: bookingError, code: "INVALID_BOOKING_TIME" });
    const providerBlock = await getProviderActiveWorkBlock(provider.id, { slot });
    if (providerBlock.blocked) {
      res.status(409).json(activeWorkHttpPayload(providerBlock));
      return;
    }

    const activeExisting = await db.query.negotiationsTable.findFirst({
      where: and(
        eq(negotiationsTable.customerId, userId),
        eq(negotiationsTable.providerId, String(providerId)),
        eq(negotiationsTable.service, String(service)),
        or(
          eq(negotiationsTable.status, "customer_offer" as NegotiationStatus),
          eq(negotiationsTable.status, "provider_counter" as NegotiationStatus)
        )
      ),
    });

    if (activeExisting) {
      res.status(409).json({
        error: "An active negotiation already exists for this provider and service",
        negotiation: activeExisting,
      });
      return;
    }

    const firstMsg: NegotiationMessage = {
      id: generateId(),
      senderId: userId,
      senderName: customerName || "Customer",
      text: `Customer offered Rs. ${amount}/hour${customerTravellingCharge ? ` + Rs. ${customerTravellingCharge} travel` : ""}`,
      offerAmount: amount,
      travellingCharge: customerTravellingCharge,
      mediaUrls: mediaValidation.paths,
      timestamp: new Date().toISOString(),
    };

    const negotiation = {
      id: generateId(),
      customerId: userId,
      clientRequestId: requestId,
      customerName: customerName || "Customer",
      providerId: String(providerId),
      providerName: providerName || provider.name,
      service: String(service),
      customerOffer: amount,
      customerTravellingCharge,
      providerCounter: null,
      providerTravellingCharge: null,
      finalPrice: null,
      finalTravellingCharge: 0,
      status: "customer_offer" as NegotiationStatus,
      address: canonicalLocation.formattedAddress,
      latitude: canonicalLocation.latitude,
      longitude: canonicalLocation.longitude,
      locationCity: canonicalLocation.city,
      locationArea: canonicalLocation.area,
      locationProvince: canonicalLocation.province,
      locationCountryCode: canonicalLocation.countryCode,
      locationSource: canonicalLocation.source,
      locationAccuracy: canonicalLocation.accuracy,
      locationConfirmedAt: canonicalLocation.confirmedAt,
      locationVerifiedAt: new Date(),
      scheduledDate: String(scheduledDate),
      scheduledTime: String(scheduledTime),
      bookingId: null,
      // Provider has 20s to respond, otherwise the offer auto-expires.
      expiresAt: nextDeadline(),
      messages: [firstMsg],
    };

    const outcome = await db.transaction(async (tx) => {
      for (const subjectId of [...new Set([userId, negotiation.providerId])].sort()) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`active-work:${subjectId}`}, 0))`);
      }

      const duplicate = await tx.query.negotiationsTable.findFirst({ where: and(eq(negotiationsTable.customerId, userId), eq(negotiationsTable.clientRequestId, requestId)) });
      if (duplicate) return { duplicate };
      const customerBlock = await getCustomerActiveWorkBlock(userId, tx);
      if (customerBlock.blocked) return { block: customerBlock };
      const providerBlock = await getProviderActiveWorkBlock(negotiation.providerId, { slot }, tx);
      if (providerBlock.blocked) return { block: providerBlock };
      return { inserted: await tx.insert(negotiationsTable).values(negotiation).onConflictDoNothing().returning() };
    });
    if (outcome.duplicate) { res.json({ negotiation: outcome.duplicate, duplicate: true }); return; }
    if (outcome.block) { res.status(409).json(activeWorkHttpPayload(outcome.block)); return; }
    const inserted = outcome.inserted || [];
    if (!inserted.length) {
      const duplicate = await db.query.negotiationsTable.findFirst({
        where: and(
          eq(negotiationsTable.customerId, userId),
          eq(negotiationsTable.clientRequestId, requestId),
        ),
      });
      if (duplicate) {
        res.json({ negotiation: duplicate, duplicate: true });
        return;
      }
      res.status(409).json({ error: "Negotiation request could not be committed" });
      return;
    }

    emitToUser(negotiation.providerId, "negotiation:new", { negotiation });
    emitToUser(negotiation.customerId, "negotiation:updated", { negotiation });
    notifyUser({
      userId: negotiation.providerId,
      title: "New offer",
      body: `${negotiation.customerName} offered Rs. ${amount}/hour${customerTravellingCharge ? ` + Rs. ${customerTravellingCharge} travel` : ""} for ${negotiation.service}`,
      type: "negotiation",
      link: `/negotiations/${negotiation.id}`,
      data: { negotiationId: negotiation.id },
    
      email: { category: "booking" },
    }).catch(() => undefined);

    res.json({ negotiation });
  } catch (e) {
    if (e instanceof LocationIntegrityError) {
      res.status(e.status).json({ error: e.message, code: e.code });
      return;
    }
    logger.error({ err: e }, "negotiation create error");
    res.status(500).json({ error: "Failed to create negotiation" });
  }
});

router.patch("/:id/counter", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const amount = toAmount(req.body?.amount);
    const travellingCharge = toAmount(req.body?.travellingCharge) ?? 0;
    const message = String(req.body?.message || "Counter offer sent").trim().slice(0, 300);

    if (!amount || amount < 100 || amount > MAX_HOURLY_OFFER_PKR) {
      res.status(400).json({ error: "Enter a valid hourly counter amount" });
      return;
    }
    if ((req.body?.travellingCharge != null && req.body.travellingCharge !== "" && toAmount(req.body.travellingCharge) === null) || travellingCharge < 0 || travellingCharge > MAX_TRAVEL_CHARGE_PKR) {
      res.status(400).json({ error: "Enter a valid travelling charge" });
      return;
    }

    const neg = await getNegotiationOr404(String(req.params.id), res, req.user!.userId);
    if (!neg) return;

    const userId = req.user!.userId;
    const role = req.user!.role;
    const isCustomer = neg.customerId === userId;
    const isProvider = neg.providerId === userId;

    if (!isCustomer && !isProvider) {
      res.status(403).json({ error: "You can only update your own negotiations" });
      return;
    }

    if (isClosed(neg.status)) {
      res.status(400).json({ error: "This negotiation is already closed" });
      return;
    }

    const msgs = [...((neg.messages as NegotiationMessage[]) || [])] as NegotiationMessage[];

    // Enforce the platform-configured round limit.
    // Each message with an offerAmount counts as one negotiation round.
    const settings = await getPlatformSettings();
    const maxRounds = settings.maxNegotiationRounds ?? 3;
    const offerRoundsUsed = msgs.filter((m) => m.offerAmount != null).length;
    if (offerRoundsUsed >= maxRounds) {
      res.status(400).json({
        error: `Maximum of ${maxRounds} negotiation rounds reached. Please accept the current offer or decline.`,
      });
      return;
    }

    let nextStatus: NegotiationStatus;
    let patch: Partial<typeof neg>;

    if (isProvider && role === "provider") {
      if (neg.status !== "customer_offer") {
        res.status(409).json({ error: "Wait for the customer to respond before countering again" });
        return;
      }
      nextStatus = "provider_counter";
      patch = {
        providerCounter: amount,
        providerTravellingCharge: travellingCharge,
        status: nextStatus,
        // Reset the response deadline for the customer.
        expiresAt: nextDeadline(),
      } as Partial<typeof neg>;
      msgs.push({
        id: generateId(),
        senderId: userId,
        senderName: neg.providerName,
        text: message || `Provider countered Rs. ${amount}/hour${travellingCharge ? ` + Rs. ${travellingCharge} travel` : ""}`,
        offerAmount: amount,
        travellingCharge,
        timestamp: new Date().toISOString(),
      });
    } else if (isCustomer && role === "customer") {
      if (neg.status !== "provider_counter") {
        res.status(409).json({ error: "Wait for the provider to respond before countering again" });
        return;
      }
      nextStatus = "customer_offer";
      patch = {
        customerOffer: amount,
        customerTravellingCharge: travellingCharge,
        status: nextStatus,
        // Reset the response deadline for the provider.
        expiresAt: nextDeadline(),
      } as Partial<typeof neg>;
      msgs.push({
        id: generateId(),
        senderId: userId,
        senderName: neg.customerName,
        text: message || `Customer offered Rs. ${amount}/hour${travellingCharge ? ` + Rs. ${travellingCharge} travel` : ""}`,
        offerAmount: amount,
        travellingCharge,
        timestamp: new Date().toISOString(),
      });
    } else {
      res.status(403).json({ error: "Invalid negotiation action for this role" });
      return;
    }

    const [updated] = await db
      .update(negotiationsTable)
      .set({
        ...patch,
        messages: msgs,
        updatedAt: new Date(),
      })
      .where(and(
        eq(negotiationsTable.id, String(req.params.id)),
        eq(negotiationsTable.status, neg.status),
        sql`date_trunc('milliseconds', ${negotiationsTable.updatedAt}) is not distinct from ${neg.updatedAt?.toISOString() ?? null}::timestamp`,
        sql`(${negotiationsTable.expiresAt} is null or ${negotiationsTable.expiresAt} > now())`,
      ))
      .returning();
    if (!updated) {
      res.status(409).json({ error: "This offer changed on another device. Refresh and try again." });
      return;
    }
    if (updated) {
      emitToUser(updated.customerId, "negotiation:updated", { negotiation: updated });
      emitToUser(updated.providerId, "negotiation:updated", { negotiation: updated });
      const recipientId = isProvider ? updated.customerId : updated.providerId;
      const actor = isProvider ? updated.providerName : updated.customerName;
      notifyUser({
        userId: recipientId,
        title: "Counter offer",
        body: `${actor} countered Rs. ${amount}/hour${travellingCharge ? ` + Rs. ${travellingCharge} travel` : ""}`,
        type: "negotiation",
        link: `/negotiations/${updated.id}`,
        data: { negotiationId: updated.id },
      
        email: { category: "booking" },
      }).catch(() => undefined);
    }
    res.json({ negotiation: updated });
  } catch (e) {
    logger.error({ err: e }, "negotiation counter error");
    res.status(500).json({ error: "Failed to counter offer" });
  }
});

router.patch("/:id/accept", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const neg = await getNegotiationOr404(String(req.params.id), res, req.user!.userId);
    if (!neg) return;

    const userId = req.user!.userId;
    const role = req.user!.role;

    if (isClosed(neg.status)) {
      res.status(400).json({ error: "This negotiation is already closed" });
      return;
    }

    const isCustomer = neg.customerId === userId && role === "customer";
    const isProvider = neg.providerId === userId && role === "provider";

    let finalPrice: number | null = null;
    let finalTravellingCharge = 0;
    let text = "";

    if (isProvider) {
      const providerBlock = await getProviderActiveWorkBlock(userId, { slot: neg.scheduledDate && neg.scheduledTime ? { scheduledDate: neg.scheduledDate, scheduledTime: neg.scheduledTime } : undefined });
      if (providerBlock.blocked && providerBlock.entityId !== neg.id) {
        res.status(409).json(activeWorkHttpPayload(providerBlock));
        return;
      }
      if (neg.status !== "customer_offer") {
        res.status(400).json({ error: "Provider can only accept the current customer offer" });
        return;
      }
      finalPrice = neg.customerOffer;
      finalTravellingCharge = neg.customerTravellingCharge || 0;
      text = `Provider accepted Rs. ${finalPrice}/hour${finalTravellingCharge ? ` + Rs. ${finalTravellingCharge} travel` : ""}`;
    } else if (isCustomer) {
      const customerBlock = await getCustomerActiveWorkBlock(userId);
      if (customerBlock.blocked && customerBlock.entityId !== neg.id) {
        res.status(409).json(activeWorkHttpPayload(customerBlock));
        return;
      }
      if (neg.status !== "provider_counter" || neg.providerCounter == null) {
        res.status(400).json({ error: "Customer can only accept the current provider counter" });
        return;
      }
      finalPrice = neg.providerCounter;
      finalTravellingCharge = neg.providerTravellingCharge || 0;
      text = `Customer accepted Rs. ${finalPrice}/hour${finalTravellingCharge ? ` + Rs. ${finalTravellingCharge} travel` : ""}`;
    } else {
      res.status(403).json({ error: "You can only accept your own negotiations" });
      return;
    }

    const msgs = [...((neg.messages as NegotiationMessage[]) || [])] as NegotiationMessage[];
    msgs.push({
      id: generateId(),
      senderId: userId,
      senderName: isProvider ? neg.providerName : neg.customerName,
      text,
      offerAmount: finalPrice,
      travellingCharge: finalTravellingCharge,
      timestamp: new Date().toISOString(),
    });

    // Auto-create a booking from the negotiation details
    let newBookingId: string | null = null;

    // ── Atomic transaction: flip negotiation status + insert booking ───────────
    // Without this, two concurrent accept calls (e.g. both parties tap at once)
    // can both pass the isClosed() guard and both insert a booking. The DB unique
    // partial index on bookings(customer_id/provider_id) is the final safety net,
    // but the transaction ensures we re-read status inside the lock window.
    const committedBooking = await db.transaction(async (tx) => {
      for (const subjectId of [...new Set([neg.customerId, neg.providerId])].sort()) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`active-work:${subjectId}`}, 0))`);
      }
      // Lock the offer before comparing the accepted snapshot.
      await tx.execute(sql`select id from negotiations where id = ${neg.id} for update`);
      const freshNeg = await tx.query.negotiationsTable.findFirst({
        where: eq(negotiationsTable.id, String(req.params.id)),
      });
      if (!freshNeg || isClosed(freshNeg.status) || isExpired(freshNeg) || freshNeg.status !== neg.status || freshNeg.customerOffer !== neg.customerOffer || freshNeg.providerCounter !== neg.providerCounter || freshNeg.customerTravellingCharge !== neg.customerTravellingCharge || freshNeg.providerTravellingCharge !== neg.providerTravellingCharge || freshNeg.updatedAt?.getTime() !== neg.updatedAt?.getTime()) {
        throw new Error("ALREADY_CLOSED");
      }

      const acceptedRows = await tx
        .update(negotiationsTable)
        .set({
          status: "accepted",
          finalPrice,
          finalTravellingCharge,
          messages: msgs,
          updatedAt: new Date(),
        })
        .where(and(
          eq(negotiationsTable.id, String(req.params.id)),
          eq(negotiationsTable.status, freshNeg.status),
        ))
        .returning({ id: negotiationsTable.id });
      if (acceptedRows.length === 0) throw new Error("ALREADY_CLOSED");

      const [customer, provider] = await Promise.all([
        tx.query.usersTable.findFirst({ where: eq(usersTable.id, neg.customerId) }),
        tx.query.usersTable.findFirst({ where: eq(usersTable.id, neg.providerId) }),
      ]);
      if (!customer || !provider || customer.role !== "customer" || provider.role !== "provider" || customer.isBlocked || customer.isDeactivated || provider.isBlocked || provider.isDeactivated || provider.verificationStatus !== "approved") {
        throw new Error("PARTIES_UNAVAILABLE");
      }
      const customerBlock = await getCustomerActiveWorkBlock(neg.customerId, tx, neg.bookingId || undefined);
      const providerBlock = await getProviderActiveWorkBlock(neg.providerId, { slot: neg.scheduledDate && neg.scheduledTime ? { scheduledDate: neg.scheduledDate, scheduledTime: neg.scheduledTime } : undefined }, tx);
      if (customerBlock.blocked || providerBlock.blocked) throw new Error("PARTIES_UNAVAILABLE");
      if (freshNeg.bookingId) {
        const [existingBooking] = await tx.update(bookingsTable).set({
          status: "accepted",
          price: finalPrice,
          ratePerHour: finalPrice,
          visitCharge: finalTravellingCharge,
          updatedAt: new Date(),
        }).where(and(
          eq(bookingsTable.id, freshNeg.bookingId),
          eq(bookingsTable.customerId, neg.customerId),
          eq(bookingsTable.providerId, neg.providerId),
          eq(bookingsTable.status, "pending"),
        )).returning();
        if (!existingBooking) throw new Error("PARTIES_UNAVAILABLE");
        return existingBooking;
      }
      if (customer && provider) {
        newBookingId = generateId();
        const today = new Date();
        const mm = String(today.getMonth() + 1).padStart(2, "0");
        const dd = String(today.getDate()).padStart(2, "0");
        const rand = String(crypto.randomInt(10000, 100000));
        const publicId = `ATH-${today.getFullYear()}${mm}${dd}-${rand}`;

        const booking = {
          id: newBookingId,
          publicId,
          customerId: neg.customerId,
          customerName: neg.customerName,
          customerPhone: customer.phone,
          providerId: neg.providerId,
          providerName: neg.providerName,
          providerPhone: provider.phone,
          service: neg.service,
          serviceIcon: "tool",
          description: null,
          attachment: msgs.flatMap((message) => message.mediaUrls || []).find((url) => !/\.(mp4|mov|m4v)(?:$|\?)/i.test(url)) || null,
          videoUrl: msgs.flatMap((message) => message.mediaUrls || []).find((url) => /\.(mp4|mov|m4v)(?:$|\?)/i.test(url)) || null,
          address: (neg.address as string | null) || "To be confirmed",
          locationCity: neg.locationCity,
          locationArea: neg.locationArea,
          locationProvince: neg.locationProvince,
          locationCountryCode: neg.locationCountryCode,
          locationSource: neg.locationSource,
          locationAccuracy: neg.locationAccuracy,
          locationConfirmedAt: neg.locationConfirmedAt,
          locationVerifiedAt: neg.locationVerifiedAt,
          scheduledDate: (neg.scheduledDate as string | null) || today.toISOString().split("T")[0],
          scheduledTime: (neg.scheduledTime as string | null) || "10:00",
          status: "accepted",
          price: finalPrice,
          commissionAmount: 0,
          providerAmount: finalPrice,
          commissionRate: 0,
          visitCharge: finalTravellingCharge,
          ratePerHour: finalPrice,
          categorySlug: null,
          pickedLat: (neg.latitude as number | null) ?? null,
          pickedLng: (neg.longitude as number | null) ?? null,
          customerLat: (neg.latitude as number | null) ?? null,
          customerLng: (neg.longitude as number | null) ?? null,
          providerLat: null,
          providerLng: null,
          providerAccuracy: null,
          providerUpdatedAt: null,
          providerArrivedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };

        await tx.insert(bookingsTable).values(booking);
        await tx
          .update(negotiationsTable)
          .set({ bookingId: newBookingId })
          .where(eq(negotiationsTable.id, String(req.params.id)));

        return booking;
      }
      throw new Error("PARTIES_UNAVAILABLE");
    });

    if (committedBooking) {
      newBookingId = committedBooking.id;
      const booking = committedBooking;
      emitToUser(neg.customerId, "booking:updated", { booking });
      emitToUser(neg.providerId, "booking:new", { booking });
      emitToRole("admin", "admin:event", { type: "booking:new" });
      await createAdminNotification({ title: "New negotiated booking", message: "A negotiation was converted into a booking.", type: "booking", link: `/admin/bookings/${booking.id}` }, `booking:${booking.id}`).catch(error => logger.warn({ err: error }, "Admin notification delivery failed"));

      notifyUser({
        userId: neg.customerId,
        title: "Booking Confirmed!",
        body: `Your ${neg.service} booking is confirmed at Rs. ${finalPrice}/hour${finalTravellingCharge ? ` + Rs. ${finalTravellingCharge} travel` : ""}`,
        type: "booking",
        link: `/bookings/${newBookingId}`,
        data: { bookingId: newBookingId },
      
        email: { category: "booking" },
      }).catch(() => undefined);
    }

    const updated = await db.query.negotiationsTable.findFirst({
      where: eq(negotiationsTable.id, String(req.params.id)),
    });
    if (updated) {
      emitToUser(updated.customerId, "negotiation:accepted", { negotiation: updated, bookingId: newBookingId });
      emitToUser(updated.providerId, "negotiation:accepted", { negotiation: updated, bookingId: newBookingId });
      const recipientId = isProvider ? updated.customerId : updated.providerId;
      const actor = isProvider ? updated.providerName : updated.customerName;
      notifyUser({
        userId: recipientId,
        title: "Offer accepted",
        body: `${actor} accepted Rs. ${finalPrice}/hour${finalTravellingCharge ? ` + Rs. ${finalTravellingCharge} travel` : ""}`,
        type: "negotiation",
        link: `/negotiations/${updated.id}`,
        data: { negotiationId: updated.id },
      
        email: { category: "booking" },
      }).catch(() => undefined);
    }
    res.json({ negotiation: updated, bookingId: newBookingId });
  } catch (e: any) {
    if (e?.message === "PARTIES_UNAVAILABLE") {
      res.status(409).json({ error: "Customer or provider is no longer eligible for this booking. Please refresh." });
      return;
    }
    if (e?.message === "ALREADY_CLOSED") {
      res.status(409).json({ error: "This offer was already accepted or closed by the other party. Please refresh." });
      return;
    }
    logger.error({ err: e }, "negotiation accept error");
    res.status(500).json({ error: "Failed to accept offer" });
  }
});

router.patch("/:id/reject", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const neg = await getNegotiationOr404(String(req.params.id), res, req.user!.userId);
    if (!neg) return;

    const userId = req.user!.userId;
    const role = req.user!.role;
    const isCustomer = neg.customerId === userId && role === "customer";
    const isProvider = neg.providerId === userId && role === "provider";

    if (!isCustomer && !isProvider) {
      res.status(403).json({ error: "You can only reject your own negotiations" });
      return;
    }

    if (isClosed(neg.status)) {
      res.status(400).json({ error: "This negotiation is already closed" });
      return;
    }

    const customerDeclinedCounter = isCustomer && neg.status === "provider_counter";
    const nextStatus: NegotiationStatus = customerDeclinedCounter ? "customer_offer" : "rejected";
    const msgs = [...((neg.messages as NegotiationMessage[]) || [])] as NegotiationMessage[];
    msgs.push({
      id: generateId(),
      senderId: userId,
      senderName: isProvider ? neg.providerName : neg.customerName,
      text: customerDeclinedCounter
        ? "Customer declined the counter offer. Provider may send a revised offer."
        : isProvider
          ? "Provider rejected the offer"
          : "Customer withdrew the offer",
      timestamp: new Date().toISOString(),
    });

    const [updated] = await db
      .update(negotiationsTable)
      .set({
        status: nextStatus,
        expiresAt: customerDeclinedCounter ? nextDeadline() : neg.expiresAt,
        messages: msgs,
        updatedAt: new Date(),
      })
      .where(and(
        eq(negotiationsTable.id, String(req.params.id)),
        eq(negotiationsTable.status, neg.status),
        sql`date_trunc('milliseconds', ${negotiationsTable.updatedAt}) is not distinct from ${neg.updatedAt?.toISOString() ?? null}::timestamp`,
        sql`(${negotiationsTable.expiresAt} is null or ${negotiationsTable.expiresAt} > now())`,
      ))
      .returning();
    if (!updated) {
      res.status(409).json({ error: "This negotiation was already updated" });
      return;
    }
    if (updated) {
      emitToUser(updated.customerId, "negotiation:updated", { negotiation: updated });
      emitToUser(updated.providerId, "negotiation:updated", { negotiation: updated });
      if (customerDeclinedCounter) {
        notifyUser({
          userId: updated.providerId,
          title: "Counter offer declined",
          body: `${updated.customerName} declined your latest offer for ${updated.service}. You can send a revised amount.`,
          type: "negotiation",
          link: `/negotiations/${updated.id}`,
          data: { negotiationId: updated.id },
          email: { category: "booking" },
        }).catch(() => undefined);
      }
    }
    res.json({ negotiation: updated, canRecounter: customerDeclinedCounter });
  } catch (e) {
    logger.error({ err: e }, "negotiation reject error");
    res.status(500).json({ error: "Failed to reject offer" });
  }
});

export default router;

