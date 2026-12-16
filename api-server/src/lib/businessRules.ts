import { providerCommissionLimit } from "../domain/commissionDeadline";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { bookingsTable, broadcastRequestsTable, negotiationsTable, usersTable } from "@workspace/db/schema";

import { bookingBlocksTime, parseScheduledDateTime, type BookingSlot } from "../domain/booking-schedule";
import { getPlatformSettings, type PlatformSettings } from "./admin";
import { getProviderSchedules, providerScheduleAllows, scheduleAllowsSlot } from "./providerAvailability";

export const CONFIRMED_BOOKING_STATUSES = ["accepted", "on_the_way", "arrived", "started", "in_progress"] as const;

export async function lockActiveWorkSubjects(tx: Pick<typeof db, "execute">, ...subjectIds: string[]) {
  for (const id of [...new Set(subjectIds)].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`active-work:${id}`}, 0))`);
  }
}

export const ACTIVE_BOOKING_STATUSES = ["pending", "accepted", "on_the_way", "arrived", "started", "in_progress"] as const;
export const ACTIVE_NEGOTIATION_STATUSES = ["customer_offer", "provider_counter"] as const;

export type ActiveWorkBlock = {
  blocked: boolean;
  code?: "ACTIVE_BOOKING" | "ACTIVE_BROADCAST" | "ACTIVE_NEGOTIATION" | "OUTSIDE_WORKING_HOURS" | "COMMISSION_PAYMENT_REQUIRED";
  message?: string;
  entityId?: string;
};

function activeBookingStatusWhere() {
  return or(
    eq(bookingsTable.status, "pending"),
    eq(bookingsTable.status, "accepted"),
    eq(bookingsTable.status, "on_the_way"),
    eq(bookingsTable.status, "arrived"),
    eq(bookingsTable.status, "started"),
    eq(bookingsTable.status, "in_progress"),
  );
}

function activeNegotiationStatusWhere() {
  return or(
    eq(negotiationsTable.status, "customer_offer"),
    eq(negotiationsTable.status, "provider_counter"),
  );
}

type ActiveWorkReader = Pick<typeof db, "query">;

export async function getCustomerActiveWorkBlock(customerId: string, reader: ActiveWorkReader = db, excludeBookingId?: string): Promise<ActiveWorkBlock> {
  const activeBooking = await reader.query.bookingsTable.findFirst({
    where: and(eq(bookingsTable.customerId, customerId), activeBookingStatusWhere(),
      excludeBookingId ? ne(bookingsTable.id, excludeBookingId) : undefined),
  });
  if (activeBooking) {
    return {
      blocked: true,
      code: "ACTIVE_BOOKING",
      entityId: activeBooking.id,
      message: `You already have an active job #${String(activeBooking.publicId || activeBooking.id).slice(-10)}. Please complete or close this job before creating another request.`,
    };
  }

  const activeBroadcast = await reader.query.broadcastRequestsTable.findFirst({
    where: and(eq(broadcastRequestsTable.customerId, customerId), eq(broadcastRequestsTable.status, "open")),
  });
  if (activeBroadcast) {
    return {
      blocked: true,
      code: "ACTIVE_BROADCAST",
      entityId: activeBroadcast.id,
      message: `You already have an active broadcast #${String(activeBroadcast.id).slice(-6).toUpperCase()}. Please select a provider or cancel it before creating another request.`,
    };
  }

  const activeNegotiation = await reader.query.negotiationsTable.findFirst({
    where: and(eq(negotiationsTable.customerId, customerId), activeNegotiationStatusWhere()),
  });
  if (activeNegotiation) {
    return {
      blocked: true,
      code: "ACTIVE_NEGOTIATION",
      entityId: activeNegotiation.id,
      message: `You already have an active negotiation #${String(activeNegotiation.id).slice(-6).toUpperCase()}. Please accept, reject, or let it expire before starting another request.`,
    };
  }

  return { blocked: false };
}

export async function getProviderActiveWorkBlock(
  providerId: string,
  opts: { excludeBookingId?: string; slot?: BookingSlot } = {},
  reader: ActiveWorkReader = db,
): Promise<ActiveWorkBlock> {
  const now = Date.now();
  const requestedAt = opts.slot
    ? parseScheduledDateTime(opts.slot.scheduledDate, opts.slot.scheduledTime)?.getTime() : now;
  if (requestedAt === undefined || (opts.slot &&
      !await providerScheduleAllows(providerId, opts.slot.scheduledDate, opts.slot.scheduledTime, reader))) {
    return { blocked: true, code: "OUTSIDE_WORKING_HOURS", message: "This time is outside the provider’s working hours." };
  }
  const policy = await getPlatformSettings({ fresh: true, reader });
  const provider = await reader.query.usersTable.findFirst({
    columns: { pendingCommission: true, commissionLimit: true },
    where: eq(usersTable.id, providerId),
  });
  if (provider && Number(provider.pendingCommission) >= providerCommissionLimit(provider, policy, now)) {
    return { blocked: true, code: "COMMISSION_PAYMENT_REQUIRED", message: "Pay your outstanding commission before accepting more jobs." };
  }
  const confirmed = await reader.query.bookingsTable.findMany({
    columns: { id: true, publicId: true, scheduledDate: true, scheduledTime: true, status: true },
    where: and(
      eq(bookingsTable.providerId, providerId),
      inArray(bookingsTable.status, [...CONFIRMED_BOOKING_STATUSES]),
      opts.excludeBookingId ? ne(bookingsTable.id, opts.excludeBookingId) : undefined,
    ),
  });
  const activeBooking = confirmed.find(booking => bookingBlocksTime(booking, requestedAt, policy, now));
  if (activeBooking) {
    return {
      blocked: true,
      code: "ACTIVE_BOOKING",
      entityId: activeBooking.id,
      message: `You are currently busy on job #${String(activeBooking.publicId || activeBooking.id).slice(-10)}. Choose a time outside this booking’s availability window.`,
    };
  }

  const activeNegotiation = await reader.query.negotiationsTable.findFirst({
    where: and(eq(negotiationsTable.providerId, providerId), activeNegotiationStatusWhere()),
  });
  if (activeNegotiation) {
    return {
      blocked: true,
      code: "ACTIVE_NEGOTIATION",
      entityId: activeNegotiation.id,
      message: `You already have an active negotiation #${String(activeNegotiation.id).slice(-6).toUpperCase()}. Please finish it before responding to another request.`,
    };
  }

  return { blocked: false };
}

/** Upper bound for one IN(...) clause so arbitrary id lists never produce unbounded queries. */
const BUSY_CHECK_CHUNK_SIZE = 500;

export async function getBusyProviderIds(
  providerIds: string[],
  slot?: BookingSlot,
  settings?: PlatformSettings,
): Promise<Set<string>> {
  const uniqueProviderIds = [...new Set(providerIds.filter(Boolean))];
  if (uniqueProviderIds.length === 0) return new Set();

  const chunks: string[][] = [];
  for (let index = 0; index < uniqueProviderIds.length; index += BUSY_CHECK_CHUNK_SIZE) {
    chunks.push(uniqueProviderIds.slice(index, index + BUSY_CHECK_CHUNK_SIZE));
  }

  const now = Date.now();
  const requestedAt = slot ? parseScheduledDateTime(slot.scheduledDate, slot.scheduledTime)?.getTime() : now;
  if (requestedAt === undefined) return new Set(uniqueProviderIds);
  const [activeBookingChunks, activeNegotiationChunks, policy, schedules, providerBalances] = await Promise.all([
    Promise.all(
      chunks.map((chunk) =>
        db
          .select({ providerId: bookingsTable.providerId, scheduledDate: bookingsTable.scheduledDate, scheduledTime: bookingsTable.scheduledTime, status: bookingsTable.status })
          .from(bookingsTable)
          .where(and(inArray(bookingsTable.providerId, chunk), inArray(bookingsTable.status, [...CONFIRMED_BOOKING_STATUSES]))),
      ),
    ),
    Promise.all(
      chunks.map((chunk) =>
        db
          .select({ providerId: negotiationsTable.providerId })
          .from(negotiationsTable)
          .where(and(inArray(negotiationsTable.providerId, chunk), activeNegotiationStatusWhere())),
      ),
    ),
    settings ?? getPlatformSettings({ fresh: true }),
    slot ? Promise.all(chunks.map(getProviderSchedules)) : [],
    Promise.all(chunks.map(chunk => db.select({
      id: usersTable.id, pendingCommission: usersTable.pendingCommission, commissionLimit: usersTable.commissionLimit,
    }).from(usersTable).where(inArray(usersTable.id, chunk)))),
  ]);

  const outsideWorkingHours = slot ? schedules.flatMap(scheduleMap => [...scheduleMap.entries()]
    .filter(([, schedule]) => !scheduleAllowsSlot(schedule, slot.scheduledDate, slot.scheduledTime))
    .map(([providerId]) => providerId)) : [];
  return new Set([
    ...outsideWorkingHours,
    ...providerBalances.flat().filter(provider => Number(provider.pendingCommission) >= providerCommissionLimit(provider, policy, now))
      .map(provider => provider.id),
    ...activeBookingChunks.flat().filter(row => bookingBlocksTime(row, requestedAt, policy, now)).map(row => row.providerId),
    ...activeNegotiationChunks.flat().map((row) => row.providerId),
  ]);
}

export function activeWorkHttpPayload(block: ActiveWorkBlock) {
  return {
    error: block.message || "You already have an active request or job.",
    code: block.code || "ACTIVE_WORK_BLOCKED",
    entityId: block.entityId,
  };
}
