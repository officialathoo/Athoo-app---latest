import { FinanceLedgerConflictError, recordFinanceLedgerEntry } from "../lib/financeLedger";
import { parseManualCommissionPayment } from "../domain/manualFinance";
import { discardUpstreamBody } from "../lib/outboundHttp.ts";
import { parseAdminReportRange } from "../domain/adminReportRange";
import { createHash } from "node:crypto";
import { invoiceVerificationPayload } from "../lib/invoiceVerification";
import { providerCommissionIncentivesTable } from "@workspace/db/schema";
import { calculateBillingDiscount } from "../domain/billingPromotions";
import { commissionBlockCleared, commissionThresholdMask, currentCommissionLimit, providerCommissionLimit, COMMISSION_LIMIT_REASON } from "../domain/commissionDeadline";
import { hasPromoBookingRedemption, promoAudienceAllows, releaseBookingPromotion } from "../lib/promotionEligibility";
import { Router, type Response } from "express";
import { logger } from "../lib/logger";
import { db } from "@workspace/db";
import {
  adminBroadcastsTable,
  adminBlacklistTable,
  adminNotificationsTable,
  auditLogTable,
  bookingsTable,
  bookingPromoReimbursementsTable,
  notificationsTable,
  promotionsTable,
  providerDocumentsTable,
  providerDocumentUpdateRequestsTable,
  supportTicketsTable,
  ticketNotesTable,
  usersTable,
  serviceCategoriesTable,
  commissionPaymentsTable,
  serviceAddRequestsTable,
  accountDeletionRequestsTable,
  userSubscriptionsTable,
  loginHistoryTable,
  withdrawalRequestsTable,
  refundRequestsTable,
  hourlyRateRequestsTable,
  negotiationsTable,
  invoicesTable,
  reviewsTable,
  broadcastRequestsTable,
  chatsTable,
  messagesTable,
  bookingOperationsTable,
  financeLedgerTable,
  notificationTemplatesTable,
  reportIssuesTable,
  adminWorkItemViewsTable,
} from "@workspace/db/schema";
import { and, between, desc, eq, gte, ilike, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import {
  requireAdmin,
  requireAuth,
  requireSuperAdmin,
  requirePermission,
  type AuthRequest,
} from "../middlewares/auth";
import {
  generateId,
  getPlatformSettings,
  savePlatformSettings,
  PlatformSettingsValidationError,
  safeUserAllowlist,
} from "../lib/admin";
import { notifyUser, notifyUsers } from "../lib/notifications";
import { persistAdminAction } from "../lib/adminAudit";
import { parseSupportStatusPatch, parseSupportNote, parseSupportAssignee, supportRequestIdentity } from "../lib/supportValidation";
import { queueSupportNotice } from "../lib/supportNoticeQueue";
import { postgresFailure } from "../lib/emailClaimLock";
import { createAdminNotification, adminNotificationVisibility } from "../lib/adminNotifications";
import { sendEmail, renderVerificationEmail } from "../lib/email";
import { ADMIN_ROLES, validateAdminPermissions, hasAdminPermission } from "../lib/adminPermissions";
import { revokeAllUserSessions } from "../lib/session";
import { emitToRole, emitToUser, emitToUsers } from "../lib/eventBus";
import { getProviderActiveWorkBlock } from "../lib/businessRules";
import { getProviderSchedule, saveProviderSchedule, validateProviderSchedule, validateTravelRadius, providerScheduleAllows, providerWithinRadius } from "../lib/providerAvailability";
import { buildMapTileUpstreamUrl, getMapConfigurationStatus, getMapProviderConfiguration } from "../lib/mapConfiguration";
import { getRuntimeMapOverrides } from "../lib/mapRuntime";
import { getMapOperationProvider, registeredMapProviders } from "../maps/providerRegistry.ts";
import { fetchWithTimeout } from "../maps/utils.ts";
import { getRuntimeCommunicationOverrides, runtimeProviderValue } from "../lib/communicationRuntime";
import { getEmailConfigurationStatus } from "../lib/email";
import { getPushConfigurationStatus } from "../lib/push";
import { getOtpDeliveryConfigurationStatus } from "../lib/otpDelivery";
import { getStorageConfigurationStatus, testConfiguredStorageProvider } from "../lib/storageProvider";
import { getInfrastructureProviderStatus } from "../lib/infrastructureConfiguration";
import { queueStats, listFailedJobs, replayFailedJob } from "../lib/queue";
import { replayReasons, type ReplayReason } from "../lib/queueDeadLetters";
import { getUploadScannerStatus, testConfiguredUploadScanner } from "../lib/uploadScanner";
import { uploadSecurityMaintenanceStats } from "../lib/uploadSecurityMaintenance";
import { publicUserId } from "../lib/publicIds";


function isStrongAdminPassword(value: string): boolean {
  return /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{12,}$/.test(value);
}
const router = Router();
router.use(requireAuth, requireAdmin);

async function propagateChatProfileIdentity(userId: string, name: string): Promise<void> {
  const relatedChats = await db
    .select({
      participant1Id: chatsTable.participant1Id,
      participant2Id: chatsTable.participant2Id,
    })
    .from(chatsTable)
    .where(or(
      eq(chatsTable.participant1Id, userId),
      eq(chatsTable.participant2Id, userId),
    ))
    .limit(5_000);

  await Promise.all([
    db.update(chatsTable).set({ participant1Name: name }).where(eq(chatsTable.participant1Id, userId)),
    db.update(chatsTable).set({ participant2Name: name }).where(eq(chatsTable.participant2Id, userId)),
  ]);

  const recipients = new Set<string>([userId]);
  for (const chat of relatedChats) {
    if (chat.participant1Id !== userId) recipients.add(chat.participant1Id);
    if (chat.participant2Id !== userId) recipients.add(chat.participant2Id);
  }

  emitToUsers([...recipients], "profile:updated", { userId, name });
}

router.get("/me", async (req: AuthRequest, res) => {
  try {
    const admin = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, req.user!.userId),
    });

    if (!admin) {
      return res.status(404).json({ error: "Admin not found" });
    }

    return res.json({ admin: safeUserAllowlist(admin) });
  } catch (error) {
    logger.error({ err: error }, "admin me error");
    return res.status(500).json({ error: "Failed to load admin profile" });
  }
});

const availableProvider = and(
  eq(usersTable.isAvailable, true),
  eq(usersTable.isBlocked, false),
  eq(usersTable.isDeactivated, false),
);
const unresolvedSupportTicket = inArray(supportTicketsTable.status, ["open", "in_progress"]);
const openNegotiation = inArray(negotiationsTable.status, ["customer_offer", "provider_counter"]);

function overdueNegotiation(now: Date) {
  return and(openNegotiation, lte(negotiationsTable.expiresAt, now));
}

function activePromotion(now: Date) {
  return and(
    eq(promotionsTable.isActive, true),
    or(sql`${promotionsTable.validFrom} is null`, lte(promotionsTable.validFrom, now)),
    or(sql`${promotionsTable.validUntil} is null`, gte(promotionsTable.validUntil, now)),
    sql`(${promotionsTable.maxUses} IS NULL OR coalesce(${promotionsTable.usedCount}, 0) < ${promotionsTable.maxUses})`,
  );
}

function staleAcceptedBooking(now: Date) {
  return and(eq(bookingsTable.status, "accepted"), lte(bookingsTable.updatedAt, new Date(now.getTime() - 2 * 60 * 60 * 1000)));
}

const completedJobValue = sql`coalesce(${bookingsTable.price}, 0) + coalesce(${bookingsTable.visitCharge}, 0)`;
const pendingProviderDues = and(eq(usersTable.role, "provider"), sql`${usersTable.pendingCommission} > 0`);

router.get("/dashboard", requirePermission("dashboard.read"), async (req: AuthRequest, res) => {
  try {
    const now = new Date();
    const can = (permission: string) => hasAdminPermission(req.user!, permission);
    const canFinance = can("finance.read");
    const canBookings = can("bookings.read");
    const scopedNumber = (allowed: boolean, value: unknown) => allowed ? Number(value || 0) : 0;

    const [
      userStats,
      bookingStats,
      openSupportTickets,
      activePromotions,
      activeCategories,
      pendingCommissionPayments,
      pendingWithdrawals,
      pendingRefunds,
      pendingServiceRequests,
      pendingRateRequests,
      pendingDeletionRequests,
      pendingSubscriptions,
      activeSubscriptions,
      activeNegotiations,
      overdueNegotiations,
      recentBookings,
      settings,
    ] = await Promise.all([
      db.select({
        users: sql<number>`count(*)::int`,
        providers: sql<number>`count(*) filter (where ${usersTable.role} = 'provider')::int`,
        customers: sql<number>`count(*) filter (where ${usersTable.role} = 'customer')::int`,
        admins: sql<number>`count(*) filter (where ${usersTable.role} = 'admin')::int`,
        pendingVerification: sql<number>`count(*) filter (where ${usersTable.role} = 'provider' and ${usersTable.isDeactivated} = false and ${eq(usersTable.verificationStatus, "pending")})::int`,
        approvedVerification: sql<number>`count(*) filter (where ${usersTable.role} = 'provider' and ${usersTable.isDeactivated} = false and ${eq(usersTable.verificationStatus, "approved")})::int`,
        onlineProviders: sql<number>`count(*) filter (where ${usersTable.role} = 'provider' and ${availableProvider})::int`,
        blockedProviders: sql<number>`count(*) filter (where ${usersTable.role} = 'provider' and ${usersTable.isBlocked} = true)::int`,
        premiumUsers: sql<number>`count(*) filter (where ${usersTable.isPremium} = true)::int`,
        totalCommission: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${usersTable.totalCommission}) filter (where ${usersTable.role} = 'provider'), 0) ELSE 0 END`,
        pendingCommission: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${usersTable.pendingCommission}) filter (where ${pendingProviderDues}), 0) ELSE 0 END`,
      }).from(usersTable),
      db.select({
        pendingBookings: sql<number>`count(*) filter (where ${bookingsTable.status} = 'pending')::int`,
        acceptedBookings: sql<number>`count(*) filter (where ${bookingsTable.status} = 'accepted')::int`,
        inProgressBookings: sql<number>`count(*) filter (where ${bookingsTable.status} = 'in_progress')::int`,
        completedBookings: sql<number>`count(*) filter (where ${bookingsTable.status} = 'completed')::int`,
        cancelledBookings: sql<number>`count(*) filter (where ${bookingsTable.status} = 'cancelled')::int`,
        staleAcceptedBookings: sql<number>`count(*) filter (where ${staleAcceptedBooking(now)})::int`,
        completedJobValue: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${completedJobValue}) filter (where ${bookingsTable.status} = 'completed'), 0) ELSE 0 END`,
        earnedCommission: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${bookingsTable.commissionAmount}) filter (where ${bookingsTable.status} = 'completed'), 0) ELSE 0 END`,
      }).from(bookingsTable),
      can("support.read") ? db.$count(supportTicketsTable, unresolvedSupportTicket) : Promise.resolve(0),
      can("promotions.read") ? db.$count(promotionsTable, activePromotion(now)) : Promise.resolve(0),
      db.$count(serviceCategoriesTable, eq(serviceCategoriesTable.isActive, true)),
      can("finance.read") ? db.$count(commissionPaymentsTable, eq(commissionPaymentsTable.status, "pending")) : Promise.resolve(0),
      can("finance.read") ? db.$count(withdrawalRequestsTable, eq(withdrawalRequestsTable.status, "pending")) : Promise.resolve(0),
      can("finance.read") ? db.$count(refundRequestsTable, eq(refundRequestsTable.status, "pending")) : Promise.resolve(0),
      can("operations.read") ? db.$count(serviceAddRequestsTable, eq(serviceAddRequestsTable.status, "pending")) : Promise.resolve(0),
      can("verification.read") ? db.$count(hourlyRateRequestsTable, eq(hourlyRateRequestsTable.status, "pending")) : Promise.resolve(0),
      can("operations.read") ? db.$count(accountDeletionRequestsTable, eq(accountDeletionRequestsTable.status, "pending")) : Promise.resolve(0),
      can("finance.read") ? db.$count(userSubscriptionsTable, eq(userSubscriptionsTable.status, "pending")) : Promise.resolve(0),
      can("finance.read") ? db.$count(userSubscriptionsTable, eq(userSubscriptionsTable.status, "active")) : Promise.resolve(0),
      can("operations.read") ? db.$count(negotiationsTable, inArray(negotiationsTable.status, ["customer_offer", "provider_counter"])) : Promise.resolve(0),
      can("operations.read") ? db.$count(negotiationsTable, overdueNegotiation(now)) : Promise.resolve(0),
      canBookings ? db.execute<{ id: string; service: string; status: string; price: number | null; customer_name: string | null; provider_name: string | null; created_at: Date }>(
        sql`SELECT b.id, b.service, b.status, b.price, cu.name AS customer_name, pu.name AS provider_name, b.created_at FROM bookings b LEFT JOIN users cu ON cu.id = b.customer_id LEFT JOIN users pu ON pu.id = b.provider_id ORDER BY b.created_at DESC LIMIT 8`
      ) : Promise.resolve({ rows: [] }),
      can("settings.read") ? getPlatformSettings() : Promise.resolve(null),
    ]);

    const users = userStats[0] || {} as any;
    const bookings = bookingStats[0] || {} as any;
    const activeBookings = Number(bookings.acceptedBookings || 0) + Number(bookings.inProgressBookings || 0);
    const { pendingVerification, approvedVerification, onlineProviders, blockedProviders } = users;
    const { staleAcceptedBookings } = bookings;
    const alerts = [
      { key: "verification", label: "Provider verifications waiting", count: Number(pendingVerification), severity: Number(pendingVerification) >= 10 ? "high" : "medium", to: "/verification?status=pending" },
      { key: "withdrawals", label: "Withdrawal requests waiting", count: Number(pendingWithdrawals), severity: Number(pendingWithdrawals) >= 10 ? "high" : "medium", to: "/withdrawals?status=pending" },
      { key: "refunds", label: "Refund requests waiting", count: Number(pendingRefunds), severity: Number(pendingRefunds) >= 5 ? "high" : "medium", to: "/refunds?status=pending" },
      { key: "negotiations", label: "Overdue negotiations", count: Number(overdueNegotiations), severity: "high", to: "/negotiations?status=overdue" },
      { key: "accepted", label: "Accepted jobs idle for 2+ hours", count: Number(staleAcceptedBookings), severity: "high", to: "/bookings?status=stale_accepted" },
      { key: "support", label: "Open support tickets", count: Number(openSupportTickets), severity: Number(openSupportTickets) >= 20 ? "high" : "medium", to: "/complaints?status=unresolved" },
    ].filter((alert) => alert.count > 0 && can({
      verification: "verification.read", withdrawals: "finance.read", refunds: "finance.read",
      negotiations: "operations.read", accepted: "bookings.read", support: "support.read",
    }[alert.key] || "__ungranted__"));

    return res.json({
      dashboard: {
        users: scopedNumber(can("users.read"), users.users || 0),
        providers: scopedNumber(can("users.read"), users.providers || 0),
        customers: scopedNumber(can("users.read"), users.customers || 0),
        admins: scopedNumber(can("audit.read"), users.admins || 0),
        premiumUsers: scopedNumber(can("finance.read"), users.premiumUsers || 0),
        blockedProviders: scopedNumber(can("users.read"), blockedProviders),
        onlineProviders: scopedNumber(can("users.read"), onlineProviders),
        pendingBookings: scopedNumber(can("bookings.read"), bookings.pendingBookings || 0),
        acceptedBookings: scopedNumber(can("bookings.read"), bookings.acceptedBookings || 0),
        inProgressBookings: scopedNumber(can("bookings.read"), bookings.inProgressBookings || 0),
        activeBookings: scopedNumber(canBookings, activeBookings),
        completedBookings: scopedNumber(can("bookings.read"), bookings.completedBookings || 0),
        cancelledBookings: scopedNumber(can("bookings.read"), bookings.cancelledBookings || 0),
        pendingVerification: scopedNumber(can("verification.read"), pendingVerification),
        approvedVerification: scopedNumber(can("verification.read"), approvedVerification),
        openSupportTickets: Number(openSupportTickets),
        activePromotions: Number(activePromotions),
        activeCategories: scopedNumber(can("marketing.read"), activeCategories),
        pendingCommissionPayments: Number(pendingCommissionPayments),
        pendingWithdrawals: Number(pendingWithdrawals),
        pendingRefunds: Number(pendingRefunds),
        pendingServiceRequests: Number(pendingServiceRequests),
        pendingRateRequests: Number(pendingRateRequests),
        pendingDeletionRequests: Number(pendingDeletionRequests),
        pendingSubscriptions: Number(pendingSubscriptions),
        activeSubscriptions: Number(activeSubscriptions),
        activeNegotiations: Number(activeNegotiations),
        overdueNegotiations: Number(overdueNegotiations),
        staleAcceptedBookings: scopedNumber(can("bookings.read"), staleAcceptedBookings),
        totalCommission: scopedNumber(can("finance.read"), users.totalCommission || 0),
        pendingCommission: scopedNumber(can("finance.read"), users.pendingCommission || 0),
        earnedCommission: scopedNumber(can("finance.read"), bookings.earnedCommission || 0),
        completedJobValue: scopedNumber(can("finance.read"), bookings.completedJobValue || 0),
        totalRevenue: scopedNumber(can("finance.read"), bookings.completedJobValue || 0),
        alerts,
        recentBookings: !canBookings ? [] : Array.isArray(recentBookings) ? recentBookings.map((b: any) => ({
          id: b.id,
          service: b.service,
          status: b.status,
          price: b.price,
          customerName: b.customer_name,
          providerName: b.provider_name,
          createdAt: b.created_at,
        })) : (recentBookings as any)?.rows?.map((b: any) => ({
          id: b.id,
          service: b.service,
          status: b.status,
          price: b.price,
          customerName: b.customer_name,
          providerName: b.provider_name,
          createdAt: b.created_at,
        })) ?? [],
        settings,
        generatedAt: now.toISOString(),
      },
    });
  } catch (error) {
    logger.error({ err: error }, "admin dashboard error");
    return res.status(500).json({ error: "Failed to load dashboard" });
  }
});



function adminWorkText(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return fallback;
  return String(value);
}

function adminWorkPreview(value: unknown, limit: number, fallback = ""): string {
  return adminWorkText(value, fallback).slice(0, limit);
}

function adminWorkMoney(value: unknown): string {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount.toLocaleString("en-PK") : "0";
}

const configuredAdminOperationsTimeoutMs = Number(process.env.ADMIN_OPERATIONS_SOURCE_TIMEOUT_MS || 5_000);
const ADMIN_OPERATIONS_SOURCE_TIMEOUT_MS = Number.isFinite(configuredAdminOperationsTimeoutMs)
  ? Math.min(15_000, Math.max(1_000, Math.trunc(configuredAdminOperationsTimeoutMs)))
  : 5_000;

function withAdminWorkTimeout<T>(source: string, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`${source} operations query timed out`)),
      ADMIN_OPERATIONS_SOURCE_TIMEOUT_MS,
    );
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

type AdminWorkItem = {
  resourceType: string;
  id: string;
  status: string;
  title: string;
  description: string;
  personId?: string | null;
  personName?: string | null;
  personPublicId?: string | null;
  priority: "critical" | "high" | "normal";
  createdAt: Date | null;
  href: string;
  seen?: boolean;
};

const workItemNotificationRoutes = {
  payments: "commission_payment",
  subscriptions: "subscription",
  support: "support_ticket",
  "rate-requests": "rate_request",
  "document-renewals": "document_renewal",
  "reported-issues": "reported_issue",
} as const;

function linkedOperationKey(href: string): string | null {
  if (!href.startsWith("/") || href.startsWith("//")) return null;
  const url = new URL(href, "https://admin.invalid");
  if (url.origin !== "https://admin.invalid") return null;
  const [section, pathId] = url.pathname.replace(/^\/(?:admin\/)?/, "").split("/");
  const focus = pathId || url.searchParams.get("focus");
  if (!focus) return null;
  if (section === "requests") {
    const tab = url.searchParams.get("tab");
    if (tab === "deletions") return `deletion_request:${focus}`;
    if (tab === "services") return `service_request:${focus}`;
  }
  const type = workItemNotificationRoutes[section as keyof typeof workItemNotificationRoutes];
  return type ? `${type}:${focus}` : null;
}

function distinctOperationItems(items: AdminWorkItem[]): AdminWorkItem[] {
  const workKeys = new Set(items.filter(item => item.resourceType !== "admin_notification")
    .map(item => `${item.resourceType}:${item.id}`));
  const seen = new Set<string>();
  return items.filter(item => {
    const key = item.resourceType === "admin_notification"
      ? linkedOperationKey(item.href) || `admin_notification:${item.id}`
      : `${item.resourceType}:${item.id}`;
    if (item.resourceType === "admin_notification" && workKeys.has(key)) return false;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

router.get("/operations-inbox", requirePermission("dashboard.read"), async (req: AuthRequest, res) => {
  try {
    const startedAt = Date.now();
    const perTypeLimit = Math.min(30, Math.max(5, Number(req.query.perTypeLimit) || 20));
    const requestedType = String(req.query.type || "all").trim();
    const visibility = String(req.query.visibility || "all").trim();
    const search = String(req.query.search || "").trim().slice(0, 120).toLowerCase();
    const fromValue = String(req.query.from || "").trim();
    const toValue = String(req.query.to || "").trim();
    const from = fromValue ? new Date(`${fromValue}T00:00:00.000Z`) : null;
    const to = toValue ? new Date(`${toValue}T23:59:59.999Z`) : null;
    const supportedTypes = new Set([
      "all", "admin_notification", "inactive_account_review", "provider_verification", "document_renewal",
      "rate_request", "refund", "withdrawal", "commission_payment", "subscription", "support_ticket",
      "reported_issue", "service_request", "deletion_request", "overdue_negotiation",
    ]);
    if (!supportedTypes.has(requestedType)) return res.status(400).json({ error: "Invalid operations inbox type" });
    if (!["all", "seen", "unseen"].includes(visibility)) return res.status(400).json({ error: "Invalid operations inbox visibility" });
    if (from && Number.isNaN(from.getTime())) return res.status(400).json({ error: "Invalid operations inbox from date" });
    if (to && Number.isNaN(to.getTime())) return res.status(400).json({ error: "Invalid operations inbox to date" });
    if (from && to && from > to) return res.status(400).json({ error: "Operations inbox date range is invalid" });
    const includeType = (type: string) => requestedType === "all" || requestedType === type;
    const queries: Array<{ source: string; promise: Promise<AdminWorkItem[]> }> = [];
    const enqueue = (source: string, promise: Promise<AdminWorkItem[]>) => {
      queries.push({ source, promise: withAdminWorkTimeout(source, promise) });
    };

    if (hasAdminPermission(req.user!, "notifications.read") && includeType("admin_notification")) {
      const adminId = req.user!.userId;
      enqueue("admin_notification", db.select().from(adminNotificationsTable)
        .where(adminNotificationVisibility(req.user!))
        .orderBy(desc(adminNotificationsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "admin_notification", id: row.id, status: "open", title: row.title,
          description: adminWorkPreview(row.message, 180, "Admin notification"),
          priority: row.type === "error" || row.type === "security" ? "critical" as const : row.type === "warning" ? "high" as const : "normal" as const,
          createdAt: row.createdAt, href: row.link || "/",
          seen: Array.isArray(row.readByAdminIds) && row.readByAdminIds.includes(adminId),
        }))));
    }

    if (hasAdminPermission(req.user!, "users.read") && includeType("inactive_account_review")) {
      enqueue("inactive_account_review", db.select({
        id: usersTable.id, status: usersTable.inactivityState, name: usersTable.name,
        publicId: usersTable.publicId, createdAt: usersTable.inactivityReviewAt,
      }).from(usersTable).where(and(
        eq(usersTable.inactivityState, "review"),
        eq(usersTable.accountStatus, "active"),
        eq(usersTable.isDeactivated, false),
        eq(usersTable.isBlocked, false),
      )).orderBy(desc(usersTable.inactivityReviewAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
        resourceType: "inactive_account_review", id: row.id, status: row.status || "review",
        title: "Inactive account review", description: `${row.name} requires an admin retention review.`,
        personId: row.id, personName: row.name, personPublicId: row.publicId,
        priority: "normal" as const, createdAt: row.createdAt, href: `/inactive-accounts?focus=${encodeURIComponent(row.id)}`,
      }))));
    }

    if (hasAdminPermission(req.user!, "verification.read")) {
      if (includeType("provider_verification")) enqueue("provider_verification", db.select({
        id: usersTable.id, status: usersTable.verificationStatus, name: usersTable.name,
        publicId: usersTable.publicId, createdAt: usersTable.joinedAt,
      }).from(usersTable).where(and(eq(usersTable.role, "provider"), inArray(usersTable.verificationStatus, ["pending", "in_process"])))
        .orderBy(desc(usersTable.joinedAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "provider_verification", id: row.id, status: row.status || "pending",
          title: "Provider verification", description: `${row.name} is waiting for identity review.`,
          personId: row.id, personName: row.name, personPublicId: row.publicId, priority: "high" as const,
          createdAt: row.createdAt, href: `/verification?focus=${encodeURIComponent(row.id)}`,
        }))));
      if (includeType("document_renewal")) enqueue("document_renewal", db.select().from(providerDocumentUpdateRequestsTable)
        .where(eq(providerDocumentUpdateRequestsTable.status, "pending"))
        .orderBy(desc(providerDocumentUpdateRequestsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "document_renewal", id: row.id, status: row.status,
          title: "Document renewal", description: `${adminWorkText(row.documentType, "document").replace(/_/g, " ")} replacement requires review.`,
          personId: row.providerId, priority: "high" as const, createdAt: row.createdAt,
          href: `/document-renewals?focus=${encodeURIComponent(row.id)}`,
        }))));
      if (includeType("rate_request")) enqueue("rate_request", db.select().from(hourlyRateRequestsTable).where(eq(hourlyRateRequestsTable.status, "pending"))
        .orderBy(desc(hourlyRateRequestsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "rate_request", id: row.id, status: row.status || "pending", title: "Hourly rate request",
          description: `${row.providerName} requested a new rate for ${row.service}.`, personId: row.providerId,
          personName: row.providerName, priority: "normal" as const, createdAt: row.createdAt,
          href: `/rate-requests?focus=${encodeURIComponent(row.id)}`,
        }))));
    }

    if (hasAdminPermission(req.user!, "finance.write") || hasAdminPermission(req.user!, "finance.read")) {
      if (includeType("refund")) enqueue("refund", db.select().from(refundRequestsTable).where(eq(refundRequestsTable.status, "pending"))
        .orderBy(desc(refundRequestsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "refund", id: row.id, status: row.status, title: "Refund request",
          description: `${row.bookingPublicId || "Booking"} · Rs. ${adminWorkMoney(row.amountRequested)}`,
          personId: row.customerId, priority: "high" as const, createdAt: row.createdAt,
          href: `/refunds?focus=${encodeURIComponent(row.id)}`,
        }))));
      if (includeType("withdrawal")) enqueue("withdrawal", db.select().from(withdrawalRequestsTable).where(eq(withdrawalRequestsTable.status, "pending"))
        .orderBy(desc(withdrawalRequestsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "withdrawal", id: row.id, status: row.status, title: "Withdrawal request",
          description: `Provider withdrawal · Rs. ${adminWorkMoney(row.amount)}`, personId: row.providerId,
          priority: "high" as const, createdAt: row.createdAt, href: `/withdrawals?focus=${encodeURIComponent(row.id)}`,
        }))));
      if (includeType("commission_payment")) enqueue("commission_payment", db.select().from(commissionPaymentsTable).where(eq(commissionPaymentsTable.status, "pending"))
        .orderBy(desc(commissionPaymentsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "commission_payment", id: row.id, status: row.status, title: "Commission payment",
          description: `Payment proof · Rs. ${adminWorkMoney(row.amount)}${row.reference ? ` · ${row.reference}` : ""}`,
          personId: row.providerId, priority: "normal" as const, createdAt: row.createdAt,
          href: `/commission?focus=${encodeURIComponent(row.id)}`,
        }))));
      if (includeType("subscription")) enqueue("subscription", db.select().from(userSubscriptionsTable).where(eq(userSubscriptionsTable.status, "pending"))
        .orderBy(desc(userSubscriptionsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "subscription", id: row.id, status: row.status, title: "Subscription review",
          description: `Premium application · Rs. ${adminWorkMoney(row.amount)}`, personId: row.userId,
          priority: "normal" as const, createdAt: row.createdAt, href: `/plans?tab=subs&status=pending&focus=${encodeURIComponent(row.id)}`,
        }))));
    }

    if (hasAdminPermission(req.user!, "complaints.read") || hasAdminPermission(req.user!, "support.read")) {
      if (includeType("support_ticket")) enqueue("support_ticket", db.select().from(supportTicketsTable).where(inArray(supportTicketsTable.status, ["open", "in_progress"]))
        .orderBy(desc(supportTicketsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "support_ticket", id: row.id, status: row.status, title: row.subject,
          description: adminWorkPreview(row.message, 160, "Support request"), personId: row.userId, personName: row.userName,
          priority: row.priority === "urgent" ? "critical" as const : row.priority === "high" ? "high" as const : "normal" as const,
          createdAt: row.createdAt, href: `/complaints?focus=${encodeURIComponent(row.id)}`,
        }))));
      if (includeType("reported_issue")) enqueue("reported_issue", db.select().from(reportIssuesTable).where(inArray(reportIssuesTable.status, ["open", "under_review"]))
        .orderBy(desc(reportIssuesTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "reported_issue", id: row.id, status: row.status || "open", title: `Reported issue: ${row.category}`,
          description: adminWorkPreview(row.description, 160, "Reported issue"), personId: row.reporterId, personName: row.reporterName,
          priority: row.category === "fraud" ? "critical" as const : "high" as const, createdAt: row.createdAt,
          href: `/reported-issues?focus=${encodeURIComponent(row.id)}`,
        }))));
    }

    if (hasAdminPermission(req.user!, "operations.read")) {
      if (includeType("service_request")) enqueue("service_request", db.select().from(serviceAddRequestsTable).where(eq(serviceAddRequestsTable.status, "pending"))
        .orderBy(desc(serviceAddRequestsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "service_request", id: row.id, status: row.status, title: "Service addition request",
          description: row.serviceName, personId: row.providerId, priority: "normal" as const, createdAt: row.createdAt,
          href: `/requests?tab=services&focus=${encodeURIComponent(row.id)}`,
        }))));
      if (includeType("deletion_request")) enqueue("deletion_request", db.select().from(accountDeletionRequestsTable).where(eq(accountDeletionRequestsTable.status, "pending"))
        .orderBy(desc(accountDeletionRequestsTable.createdAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
          resourceType: "deletion_request", id: row.id, status: row.status, title: "Account deletion request",
          description: row.reason || "Deletion requires operational review.", personId: row.userId,
          priority: "high" as const, createdAt: row.createdAt, href: `/requests?tab=deletions&focus=${encodeURIComponent(row.id)}`,
        }))));
      const overdue = new Date();
      if (includeType("overdue_negotiation")) enqueue("overdue_negotiation", db.select().from(negotiationsTable).where(and(
        inArray(negotiationsTable.status, ["customer_offer", "provider_counter"]),
        lte(negotiationsTable.expiresAt, overdue),
      )).orderBy(desc(negotiationsTable.updatedAt)).limit(perTypeLimit).then((rows) => rows.map((row) => ({
        resourceType: "overdue_negotiation", id: row.id, status: row.status, title: "Overdue negotiation",
        description: `${row.customerName} ↔ ${row.providerName} · ${row.service}`, personId: row.customerId,
        personName: row.customerName, priority: "high" as const, createdAt: row.updatedAt,
        href: `/negotiations?focus=${encodeURIComponent(row.id)}`,
      }))));
    }

    const settled = await Promise.allSettled(queries.map((query) => query.promise));
    const degradedSources: string[] = [];
    let items: AdminWorkItem[] = [];
    settled.forEach((result, index) => {
      if (result.status === "fulfilled") {
        items.push(...result.value);
        return;
      }
      const source = queries[index]?.source || `source-${index + 1}`;
      degradedSources.push(source);
      logger.warn({ err: result.reason, source, adminId: req.user!.userId }, "admin operations inbox source unavailable");
    });

    items = distinctOperationItems(items);
    const personIds = [...new Set(items.map((item) => item.personId).filter((value): value is string => Boolean(value)))];
    let people: Array<{ id: string; name: string; publicId: string }> = [];
    if (personIds.length) {
      try {
        people = await db.select({ id: usersTable.id, name: usersTable.name, publicId: usersTable.publicId })
          .from(usersTable)
          .where(inArray(usersTable.id, personIds.slice(0, perTypeLimit * Math.max(1, queries.length))));
      } catch (error) {
        degradedSources.push("person_lookup");
        logger.warn({ err: error, adminId: req.user!.userId }, "admin operations inbox person lookup unavailable");
      }
    }
    const personMap = new Map(people.map((person) => [person.id, person]));

    let views: Array<{ resourceType: string; resourceId: string }> = [];
    const resourceIds = [...new Set(items.map((item) => item.id))];
    if (resourceIds.length) {
      try {
        views = await db.select({
          resourceType: adminWorkItemViewsTable.resourceType,
          resourceId: adminWorkItemViewsTable.resourceId,
        }).from(adminWorkItemViewsTable).where(and(
          eq(adminWorkItemViewsTable.adminId, req.user!.userId),
          inArray(adminWorkItemViewsTable.resourceId, resourceIds),
        ));
      } catch (error) {
        degradedSources.push("seen_state");
        logger.warn({ err: error, adminId: req.user!.userId }, "admin operations inbox seen state unavailable");
      }
    }
    const seenKeys = new Set(views.map((view) => `${view.resourceType}:${view.resourceId}`));

    items = items.map((item) => {
      const person = item.personId ? personMap.get(item.personId) : null;
      return {
        ...item,
        personName: item.personName || person?.name || null,
        personPublicId: item.personPublicId || person?.publicId || null,
        seen: Boolean(item.seen) || seenKeys.has(`${item.resourceType}:${item.id}`),
      };
    });

    if (search) items = items.filter((item) => [item.title, item.description, item.personName, item.personPublicId, item.id].some((value) => String(value || "").toLowerCase().includes(search)));
    if (requestedType !== "all") items = items.filter((item) => item.resourceType === requestedType);
    if (visibility === "unseen") items = items.filter((item) => !item.seen);
    if (visibility === "seen") items = items.filter((item) => item.seen);
    if (from) items = items.filter((item) => item.createdAt && item.createdAt >= from);
    if (to) items = items.filter((item) => item.createdAt && item.createdAt <= to);
    items.sort((a, b) => {
      const severity = { critical: 3, high: 2, normal: 1 } as const;
      if (a.seen !== b.seen) return a.seen ? 1 : -1;
      if (severity[a.priority] !== severity[b.priority]) return severity[b.priority] - severity[a.priority];
      return Number(b.createdAt || 0) - Number(a.createdAt || 0);
    });

    res.setHeader("Server-Timing", `operations-inbox;dur=${Date.now() - startedAt}`);
    return res.json({
      items,
      summary: {
        totalOpen: items.length,
        unseen: items.filter((item) => !item.seen).length,
        critical: items.filter((item) => item.priority === "critical").length,
        high: items.filter((item) => item.priority === "high").length,
      },
      generatedAt: new Date().toISOString(),
      degradedSources: [...new Set(degradedSources)],
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    logger.error({ err: error }, "admin operations inbox error");
    return res.status(500).json({ error: "Failed to load operations inbox" });
  }
});

router.post("/operations-inbox/seen", requirePermission("dashboard.read"), async (req: AuthRequest, res) => {
  try {
    const rawItems = Array.isArray(req.body?.items) ? req.body.items.slice(0, 200) : [];
    const items = rawItems.map((item: any) => ({
      resourceType: String(item?.resourceType || "").trim(),
      resourceId: String(item?.resourceId || item?.id || "").trim(),
    })).filter((item: any) => /^[a-z0-9_]{2,60}$/.test(item.resourceType) && item.resourceId.length >= 8 && item.resourceId.length <= 120);
    if (!items.length) return res.status(400).json({ error: "At least one valid work item is required" });
    const now = new Date();
    await db.insert(adminWorkItemViewsTable).values(items.map((item: any) => ({
      id: generateId(), adminId: req.user!.userId, resourceType: item.resourceType, resourceId: item.resourceId, seenAt: now,
    }))).onConflictDoUpdate({
      target: [adminWorkItemViewsTable.adminId, adminWorkItemViewsTable.resourceType, adminWorkItemViewsTable.resourceId],
      set: { seenAt: now },
    });
    const notificationIds = items.filter((item: any) => item.resourceType === "admin_notification").map((item: any) => item.resourceId);
    if (notificationIds.length) {
      const adminId = req.user!.userId;
      await db.update(adminNotificationsTable).set({
        readByAdminIds: sql`COALESCE(${adminNotificationsTable.readByAdminIds}, '[]'::jsonb) || jsonb_build_array(${adminId}::text)`,
      }).where(and(
        inArray(adminNotificationsTable.id, notificationIds),
        adminNotificationVisibility(req.user!),
        sql`NOT (COALESCE(${adminNotificationsTable.readByAdminIds}, '[]'::jsonb) @> jsonb_build_array(${adminId}::text))`,
      ));
    }
    return res.json({ success: true, seen: items.length });
  } catch (error) {
    logger.error({ err: error }, "admin operations inbox seen error");
    return res.status(500).json({ error: "Failed to update work-item visibility" });
  }
});

// CUSTOMER MANAGEMENT
router.get("/customers", requirePermission("users.read"), async (req: AuthRequest, res) => {
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status : "all";
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;
    const sort = ["name", "joinedAt", "totalJobs"].includes(String(req.query.sort)) ? String(req.query.sort) : "joinedAt";
    const direction = req.query.direction === "asc" ? "asc" : "desc";
    const from = typeof req.query.from === "string" && req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const to = typeof req.query.to === "string" && req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;
    const conditions: any[] = [eq(usersTable.role, "customer")];
    if (search) conditions.push(or(
      ilike(usersTable.publicId, `%${search}%`),
      ilike(usersTable.name, `%${search}%`),
      ilike(usersTable.phone, `%${search}%`),
      ilike(usersTable.email, `%${search}%`),
    ));
    if (from && !Number.isNaN(from.getTime())) conditions.push(gte(usersTable.joinedAt, from));
    if (to && !Number.isNaN(to.getTime())) conditions.push(lte(usersTable.joinedAt, to));
    if (status === "active") conditions.push(eq(usersTable.isDeactivated, false));
    if (status === "deactivated") conditions.push(eq(usersTable.isDeactivated, true));
    const where = and(...conditions);
    const orderColumn = sort === "name" ? usersTable.name : sort === "totalJobs" ? usersTable.totalJobs : usersTable.joinedAt;
    const [rows, [countRow]] = await Promise.all([
      db.select().from(usersTable).where(where).orderBy(direction === "asc" ? sql`${orderColumn} asc` : sql`${orderColumn} desc`).limit(limit).offset(offset),
      db.select({ total: sql<number>`count(*)::int` }).from(usersTable).where(where),
    ]);
    return res.json({ customers: rows.map(safeUserAllowlist), total: Number(countRow?.total || 0), page, limit });
  } catch (error) { logger.error({ err: error }, "admin customer list error"); return res.status(500).json({ error: "Failed to load customers" }); }
});

async function findCustomer(id: string) {
  const row = await db.query.usersTable.findFirst({ where: eq(usersTable.id, id) });
  return row?.role === "customer" ? row : null;
}

router.patch("/customers/:id/deactivate", requirePermission("users.write"), async (req: AuthRequest, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 5) return res.status(400).json({ error: "A deactivation reason of at least 5 characters is required" });
  const customer = await findCustomer(String(req.params.id));
  if (!customer) return res.status(404).json({ error: "Customer not found" });
  await db.update(usersTable).set({ isDeactivated: true, updatedAt: new Date() }).where(eq(usersTable.id, customer.id));
  await revokeAllUserSessions(customer.id, "customer_deactivated_by_admin");
  await notifyUser({ userId: customer.id, title: "Account deactivated", body: reason, type: "system", link: "/profile", data: { source: "admin" }, email: { category: "security", templateKey: "account_status", variables: { status: "deactivated", reason } } }).catch(() => undefined);
  await logAdminAction(req, "customer_deactivated", "user", customer.id, { reason, customerName: customer.name });
  return res.json({ success: true });
});

router.patch("/customers/:id/reactivate", requirePermission("users.write"), async (req: AuthRequest, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 5) return res.status(400).json({ error: "A reactivation reason of at least 5 characters is required" });
  const customer = await findCustomer(String(req.params.id));
  if (!customer) return res.status(404).json({ error: "Customer not found" });
  await db.update(usersTable).set({ isDeactivated: false, updatedAt: new Date() }).where(eq(usersTable.id, customer.id));
  await notifyUser({ userId: customer.id, title: "Account reactivated", body: reason, type: "system", link: "/profile", data: { source: "admin" }, email: { category: "security", templateKey: "account_status", variables: { status: "active", reason } } }).catch(() => undefined);
  await logAdminAction(req, "customer_reactivated", "user", customer.id, { reason, customerName: customer.name });
  return res.json({ success: true });
});

router.post("/customers/:id/revoke-sessions", requirePermission("users.write"), async (req: AuthRequest, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 5) return res.status(400).json({ error: "A force-logout reason of at least 5 characters is required" });
  const customer = await findCustomer(String(req.params.id));
  if (!customer) return res.status(404).json({ error: "Customer not found" });
  await revokeAllUserSessions(customer.id, "customer_sessions_revoked_by_admin");
  await logAdminAction(req, "customer_sessions_revoked", "user", customer.id, { reason, customerName: customer.name });
  return res.json({ success: true });
});

router.patch("/customers/:id/profile", requirePermission("users.write"), async (req: AuthRequest, res) => {
  const reason = String(req.body?.reason || "").trim();
  const name = String(req.body?.name || "").trim();
  const location = req.body?.location == null ? null : String(req.body.location).trim();
  const bio = req.body?.bio == null ? null : String(req.body.bio).trim();
  if (reason.length < 5) return res.status(400).json({ error: "A profile-change reason of at least 5 characters is required" });
  if (name.length < 2 || name.length > 80) return res.status(400).json({ error: "Name must be 2 to 80 characters" });
  if (location && location.length > 120) return res.status(400).json({ error: "Location is too long" });
  if (bio && bio.length > 500) return res.status(400).json({ error: "Bio must be 500 characters or fewer" });
  const customer = await findCustomer(String(req.params.id));
  if (!customer) return res.status(404).json({ error: "Customer not found" });
  await db.update(usersTable).set({ name, location, bio, updatedAt: new Date() }).where(eq(usersTable.id, customer.id));
  await propagateChatProfileIdentity(customer.id, name);
  await logAdminAction(req, "customer_profile_corrected", "user", customer.id, { reason, before: { name: customer.name, location: customer.location, bio: customer.bio }, after: { name, location, bio } });
  return res.json({ success: true });
});

function userActivityCapabilities(admin: NonNullable<AuthRequest["user"]>) {
  return {
    bookings: hasAdminPermission(admin, "bookings.read"),
    finance: hasAdminPermission(admin, "finance.read"),
    support: hasAdminPermission(admin, "complaints.read"),
    audit: hasAdminPermission(admin, "audit.read"),
    verification: hasAdminPermission(admin, "verification.read"),
    broadcasts: hasAdminPermission(admin, "broadcasts.read"),
    notifications: hasAdminPermission(admin, "notifications.read"),
  };
}

router.get("/customers/:id/activity", requirePermission("users.read"), async (req: AuthRequest, res) => {
  try {
    const userId = String(req.params.id);
    const customer = await findCustomer(userId);
    if (!customer) return res.status(404).json({ error: "Customer not found" });
    const capabilities = userActivityCapabilities(req.user!);
    const [bookings, negotiations, notifications, tickets, reviewsGiven, invoices, refunds, logins, broadcasts] = await Promise.all([
      capabilities.bookings ? db.select().from(bookingsTable).where(eq(bookingsTable.customerId, userId)).orderBy(desc(bookingsTable.createdAt)).limit(200) : Promise.resolve([]),
      capabilities.bookings ? db.select().from(negotiationsTable).where(eq(negotiationsTable.customerId, userId)).orderBy(desc(negotiationsTable.createdAt)).limit(100) : Promise.resolve([]),
      capabilities.notifications ? db.select().from(notificationsTable).where(eq(notificationsTable.userId, userId)).orderBy(desc(notificationsTable.createdAt)).limit(100) : [],
      capabilities.support ? db.select().from(supportTicketsTable).where(eq(supportTicketsTable.userId, userId)).orderBy(desc(supportTicketsTable.createdAt)).limit(50) : Promise.resolve([]),
      capabilities.support ? db.select().from(reviewsTable).where(eq(reviewsTable.reviewerId, userId)).orderBy(desc(reviewsTable.createdAt)).limit(50) : [],
      capabilities.finance ? db.select().from(invoicesTable).where(eq(invoicesTable.customerId, userId)).orderBy(desc(invoicesTable.createdAt)).limit(100) : Promise.resolve([]),
      capabilities.finance ? db.select().from(refundRequestsTable).where(eq(refundRequestsTable.customerId, userId)).orderBy(desc(refundRequestsTable.createdAt)).limit(50) : Promise.resolve([]),
      capabilities.audit ? db.select().from(loginHistoryTable).where(eq(loginHistoryTable.userId, userId)).orderBy(desc(loginHistoryTable.createdAt)).limit(50) : Promise.resolve([]),
      capabilities.broadcasts ? db.select().from(broadcastRequestsTable).where(eq(broadcastRequestsTable.customerId, userId)).orderBy(desc(broadcastRequestsTable.createdAt)).limit(100) : [],
    ]);
    const completed = bookings.filter((b: any) => b.status === "completed");
    return res.json({ user: safeUserAllowlist(customer), capabilities, stats: { totalBookings: bookings.length, active: bookings.filter((b: any) => ["pending", "accepted", "in_progress"].includes(b.status)).length, completed: completed.length, cancelled: bookings.filter((b: any) => b.status === "cancelled").length, totalAmount: completed.reduce((sum: number, b: any) => sum + Number(b.price || 0), 0), offersSubmitted: negotiations.length, offersAccepted: negotiations.filter((n: any) => n.status === "accepted").length, offersRejected: negotiations.filter((n: any) => n.status === "rejected").length, notifications: notifications.length, complaints: tickets.length }, bookings, negotiations, notifications, complaints: tickets, reviewsGiven, reviewsReceived: [], invoices, commissions: [], withdrawals: [], refunds, loginHistory: logins, broadcasts, documents: [] });
  } catch (error) { logger.error({ err: error }, "admin customer activity error"); return res.status(500).json({ error: "Failed to load customer activity" }); }
});

router.get("/users", requirePermission("users.read"), async (req: AuthRequest, res) => {
  try {
    const role =
      typeof req.query.role === "string" && req.query.role.trim()
        ? req.query.role.trim()
        : undefined;
    const search =
      typeof req.query.search === "string" && req.query.search.trim()
        ? req.query.search.trim()
        : undefined;

    const conditions = [] as any[];
    if (req.user!.adminRole !== "super_admin") conditions.push(ne(usersTable.role, "admin"));
    if (role) conditions.push(eq(usersTable.role, role));
    if (search) {
      conditions.push(
        or(
          ilike(usersTable.publicId, `%${search}%`),
          ilike(usersTable.name, `%${search}%`),
          ilike(usersTable.phone, `%${search}%`),
          ilike(usersTable.email, `%${search}%`)
        )
      );
    }

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const offset = (page - 1) * limit;

    const users = await db
      .select()
      .from(usersTable)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(usersTable.updatedAt))
      .limit(limit)
      .offset(offset);

    return res.json({ users: users.map((user) => safeUserAllowlist(user)), page, limit });
  } catch (error) {
    logger.error({ err: error }, "admin users error");
    return res.status(500).json({ error: "Failed to load users" });
  }
});

router.get("/users/:id", requirePermission("users.read"), async (req: AuthRequest, res) => {
  try {
    const user = await db.query.usersTable.findFirst({
      where: and(
        eq(usersTable.id, String(req.params.id)),
        req.user!.adminRole === "super_admin" ? undefined : ne(usersTable.role, "admin"),
      ),
    });

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    return res.json({ user: safeUserAllowlist(user) });
  } catch (error) {
    logger.error({ err: error }, "admin user detail error");
    return res.status(500).json({ error: "Failed to load user details" });
  }
});

router.patch("/users/:id/status", requirePermission("users.write"), async (_req, res) => {
  return res.status(410).json({ error: "Generic account status updates are disabled. Use the provider-specific verification, block, or deactivation workflow, or the dedicated customer workflow." });
});

router.get("/providers", requirePermission("users.read"), async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const offset = (page - 1) * limit;
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "all";
    const from = typeof req.query.from === "string" && req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const to = typeof req.query.to === "string" && req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;
    const conditions: any[] = [eq(usersTable.role, "provider")];
    if (search) {
      conditions.push(or(
        ilike(usersTable.publicId, `%${search}%`),
        ilike(usersTable.name, `%${search}%`),
        ilike(usersTable.phone, `%${search}%`),
        ilike(usersTable.email, `%${search}%`),
        ilike(usersTable.cnicNumber, `%${search}%`),
      ));
    }
    if (from && !Number.isNaN(from.getTime())) conditions.push(gte(usersTable.joinedAt, from));
    if (to && !Number.isNaN(to.getTime())) conditions.push(lte(usersTable.joinedAt, to));
    if (status === "blocked") conditions.push(eq(usersTable.isBlocked, true));
    if (status === "verified") conditions.push(eq(usersTable.isVerified, true));
    if (status === "unverified") conditions.push(eq(usersTable.isVerified, false));
    if (status === "available") conditions.push(availableProvider);
    if (status === "offline") conditions.push(eq(usersTable.isAvailable, false));
    if (status === "deactivated") conditions.push(eq(usersTable.isDeactivated, true));

    const where = and(...conditions);
    const [providers, [summary]] = await Promise.all([
      db.select().from(usersTable).where(where).orderBy(desc(usersTable.updatedAt)).limit(limit).offset(offset),
      db.select({ total: sql<number>`count(*)::int` }).from(usersTable).where(where),
    ]);
    return res.json({ providers: providers.map((provider) => safeUserAllowlist(provider)), page, limit, total: Number(summary?.total || 0) });
  } catch (error) {
    logger.error({ err: error }, "admin providers error");
    return res.status(500).json({ error: "Failed to load providers" });
  }
});

router.patch("/providers/:id/commission-limit", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  try {
    const limit = Number((req.body as any).commissionLimit);
    if (!Number.isInteger(limit) || limit < 100 || limit > 10_000_000) {
      return res.status(400).json({ error: "Valid commissionLimit is required" });
    }

    const provider = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, String(req.params.id)),
    });
    if (!provider || provider.role !== "provider") {
      return res.status(404).json({ error: "Provider not found" });
    }

    const shouldBlock = sql<boolean>`((coalesce(${usersTable.pendingCommission}, 0) >= ${limit}
      AND NOT EXISTS (SELECT 1 FROM bookings WHERE provider_id = ${usersTable.id} AND status IN ('started', 'in_progress')))
      OR (${usersTable.blockedReason} = ${COMMISSION_LIMIT_REASON} AND coalesce(${usersTable.pendingCommission}, 0) > 0)) IS TRUE`;
    await db
      .update(usersTable)
      .set({
        commissionLimit: limit,
        isAvailable: sql<boolean>`CASE WHEN ${shouldBlock} THEN FALSE ELSE ${usersTable.isAvailable} END`,
        isBlocked: sql<boolean>`CASE WHEN ${usersTable.isBlocked} IS TRUE AND ${usersTable.blockedReason} IS DISTINCT FROM ${COMMISSION_LIMIT_REASON} THEN TRUE ELSE ${shouldBlock} END`,
        blockedReason: sql<string | null>`CASE WHEN ${usersTable.isBlocked} IS TRUE AND ${usersTable.blockedReason} IS DISTINCT FROM ${COMMISSION_LIMIT_REASON} THEN ${usersTable.blockedReason} WHEN ${shouldBlock} THEN ${COMMISSION_LIMIT_REASON} ELSE NULL END`,
        updatedAt: new Date(),
      })
      .where(eq(usersTable.id, String(req.params.id)));

    const updated = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, String(req.params.id)),
    });
    await logAdminAction(req, "provider_commission_limit_updated", "user", req.params.id, { commissionLimit: limit });
    return res.json({ provider: safeUserAllowlist(updated) });
  } catch (error) {
    logger.error({ err: error }, "admin commission limit error");
    return res.status(500).json({ error: "Failed to update commission limit" });
  }
});

router.post("/providers/:id/commission-payment", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  try {
    const input = parseManualCommissionPayment(req.body, req.get("Idempotency-Key"));
    if (!input) return res.status(400).json({ error: "A valid positive whole-rupee amount and stable payment reference are required" });
    const { amount, reference: rawReference } = input;

    const provider = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, String(req.params.id)),
    });
    if (!provider || provider.role !== "provider") {
      return res.status(404).json({ error: "Provider not found" });
    }

    const referenceId = `${provider.id}:${rawReference}`;
    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5000ms'`);
      await tx.execute(sql`select id from users where id = ${provider.id} for update`);
      const current = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, provider.id) });
      if (!current || current.role !== "provider") return { error: "Provider not found" };
      const prior = await tx.query.financeLedgerTable.findFirst({ where: and(eq(financeLedgerTable.referenceType, "manual_commission_payment"), eq(financeLedgerTable.referenceId, referenceId)) });
      if (prior) {
        if (prior.amount !== amount || prior.providerId !== provider.id || prior.entryType !== "commission_received" || prior.paymentReference !== rawReference) return { error: "Payment reference already used with different details" };
        return { updated: current, duplicate: true };
      }
      if (amount > Number(current.pendingCommission || 0)) return { error: "Payment exceeds pending commission" };
      const nextPending = Number(current.pendingCommission || 0) - amount;
      const currentLimit = providerCommissionLimit(current, await getPlatformSettings({ fresh: true, reader: tx }));
      const working = await tx.query.bookingsTable.findFirst({
        columns: { id: true },
        where: and(eq(bookingsTable.providerId, current.id), inArray(bookingsTable.status, ["started", "in_progress"])),
      });
      const shouldBlock = (!working && nextPending >= currentLimit) ||
        (nextPending > 0 && current.blockedReason === COMMISSION_LIMIT_REASON);
      const clearedCommissionBlock = commissionBlockCleared(current, nextPending);
      const [updated] = await tx.update(usersTable)
      .set({
        pendingCommission: nextPending,
        commissionThresholdMask: current.commissionThresholdMask & commissionThresholdMask(nextPending, currentLimit),
        isBlocked: clearedCommissionBlock ? false : sql<boolean>`CASE WHEN ${usersTable.isBlocked} IS TRUE AND ${usersTable.blockedReason} IS DISTINCT FROM ${COMMISSION_LIMIT_REASON} THEN TRUE ELSE ${shouldBlock} END`,
        blockedReason: sql<string | null>`CASE WHEN ${usersTable.isBlocked} IS TRUE AND ${usersTable.blockedReason} IS DISTINCT FROM ${COMMISSION_LIMIT_REASON} THEN ${usersTable.blockedReason} WHEN ${shouldBlock} THEN ${COMMISSION_LIMIT_REASON} ELSE NULL END`,
        ...(clearedCommissionBlock ? { blockedReason: null } : {}),
        lastCommissionPaymentAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(usersTable.id, provider.id)).returning();
      await recordFinanceLedgerEntry(tx, {
        id: generateId(), entryType: "commission_received", referenceType: "manual_commission_payment",
        referenceId, providerId: provider.id, amount, paymentReference: rawReference ?? null,
        createdBy: req.user!.userId, occurredAt: new Date(),
      });
      await persistAdminAction(tx, req, "provider_commission_payment_recorded", "user", provider.id, { amount, referenceId });
      return { updated, duplicate: false };
    });
    if ("error" in outcome) return res.status(409).json({ error: outcome.error });
    const updated = outcome.updated;
    return res.json({ provider: safeUserAllowlist(updated) });
  } catch (error) {
    if (financeMutationConflict(error, res)) return;
    logger.error({ err: error }, "admin commission payment error");
    return res.status(500).json({ error: "Failed to record commission payment" });
  }
});

router.get("/bookings", requirePermission("bookings.read"), async (req, res) => {
  try {
    const status = typeof req.query.status === "string" && req.query.status.trim() ? req.query.status.trim() : undefined;
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const dateFrom = typeof req.query.dateFrom === "string" ? req.query.dateFrom.trim() : "";
    const dateTo = typeof req.query.dateTo === "string" ? req.query.dateTo.trim() : "";
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;
    const conditions = [];
    const statusCondition = status === "active"
      ? inArray(bookingsTable.status, ["accepted", "in_progress"])
      : status === "stale_accepted" ? staleAcceptedBooking(new Date())
      : status ? eq(bookingsTable.status, status) : undefined;
    if (dateFrom) conditions.push(gte(bookingsTable.scheduledDate, dateFrom));
    if (dateTo) conditions.push(lte(bookingsTable.scheduledDate, dateTo));
    if (q) {
      const like = `%${q}%`;
      conditions.push(or(
        ilike(bookingsTable.customerName, like),
        ilike(bookingsTable.providerName, like),
        ilike(bookingsTable.customerPhone, like),
        ilike(bookingsTable.providerPhone, like),
        ilike(bookingsTable.service, like),
        ilike(bookingsTable.address, like),
        eq(bookingsTable.id, q),
        eq(bookingsTable.publicId, q),
      ));
    }
    const filters = and(...conditions);
    const where = and(filters, statusCondition);
    const [bookings, countRows, statusRows] = await Promise.all([
      db.select().from(bookingsTable).where(where).orderBy(desc(bookingsTable.createdAt)).limit(limit).offset(offset),
      db.select({ count: sql<number>`count(*)::int` }).from(bookingsTable).where(where),
      db.select({ status: bookingsTable.status, count: sql<number>`count(*)::int` }).from(bookingsTable).where(filters).groupBy(bookingsTable.status),
    ]);
    const counts: Record<string, number> = { all: 0, pending: 0, accepted: 0, in_progress: 0, completed: 0, cancelled: 0 };
    for (const row of statusRows) {
      const value = Number(row.count || 0);
      counts[row.status] = value;
      counts.all += value;
    }
    return res.json({ bookings, page, limit, total: Number(countRows[0]?.count || 0), counts });
  } catch (error) {
    logger.error({ err: error }, "admin bookings error");
    return res.status(500).json({ error: "Failed to load bookings" });
  }
});

router.get("/bookings/:id/operations", requirePermission("bookings.read"), async (req, res) => {
  const bookingId = String(req.params.id);
  const booking = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, bookingId) });
  if (!booking) return res.status(404).json({ error: "Booking not found" });
  const operations = await db.select().from(bookingOperationsTable)
    .where(eq(bookingOperationsTable.bookingId, bookingId))
    .orderBy(desc(bookingOperationsTable.createdAt));
  return res.json({ booking, operations });
});

router.patch("/bookings/:id/cancel", requirePermission("bookings.write"), async (req: AuthRequest, res) => {
  try {
    const bookingId = String(req.params.id);
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 10) return res.status(400).json({ error: "A cancellation reason of at least 10 characters is required" });
    const existing = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, bookingId) });
    if (!existing) return res.status(404).json({ error: "Booking not found" });
    if (!["pending", "accepted"].includes(existing.status)) return res.status(409).json({ error: "Only pending or accepted unstarted bookings can be cancelled by operations" });
    if (existing.providerArrivedAt || existing.jobStartedAt || existing.paymentStatus !== "pending") {
      return res.status(409).json({ error: "This booking has arrival, work, or payment activity and must use the dispute workflow" });
    }
    const admin = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    const result = await db.transaction(async (tx) => {
      const [updated] = await tx.update(bookingsTable).set({ status: "cancelled", updatedAt: new Date() })
        .where(and(eq(bookingsTable.id, bookingId), eq(bookingsTable.status, existing.status))).returning();
      if (!updated) return null;
      if (existing.status !== "completed") await releaseBookingPromotion(tx, updated.id, new Date());
      await tx.insert(bookingOperationsTable).values({
        id: generateId(), bookingId, adminId: req.user!.userId, adminName: admin?.name || "Athoo Admin",
        action: "cancelled", reason: reason.slice(0, 500), fromProviderId: existing.providerId,
        previousStatus: existing.status, nextStatus: "cancelled", metadata: { publicId: existing.publicId },
      });
      return updated;
    });
    if (!result) return res.status(409).json({ error: "Booking changed on another device. Refresh and try again." });
    await logAdminAction(req, "booking_cancelled_by_operations", "booking", bookingId, { reason, previousStatus: existing.status });
    emitToUser(result.customerId, "booking:cancelled", { booking: result, reason });
    emitToUser(result.providerId, "booking:cancelled", { booking: result, reason });
    await Promise.all([
      notifyUser({ userId: result.customerId, title: "Booking cancelled by Athoo", body: reason, type: "booking", link: `/bookings/${bookingId}`, data: { bookingId } }),
      notifyUser({ userId: result.providerId, title: "Booking cancelled by Athoo", body: reason, type: "booking", link: `/bookings/${bookingId}`, data: { bookingId } }),
    ]).catch(() => undefined);
    return res.json({ booking: result });
  } catch (error) {
    logger.error({ err: error }, "admin booking cancellation error");
    return res.status(500).json({ error: "Failed to cancel booking" });
  }
});

router.patch("/bookings/:id/reassign", requirePermission("bookings.write"), async (req: AuthRequest, res) => {
  try {
    const bookingId = String(req.params.id);
    const providerId = String(req.body?.providerId || "").trim();
    const reason = String(req.body?.reason || "").trim();
    if (!providerId) return res.status(400).json({ error: "A replacement provider is required" });
    if (reason.length < 10) return res.status(400).json({ error: "A reassignment reason of at least 10 characters is required" });
    const existing = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, bookingId) });
    if (!existing) return res.status(404).json({ error: "Booking not found" });
    if (existing.status !== "pending") return res.status(409).json({ error: "Only pending, unaccepted bookings can be reassigned" });
    if (existing.providerArrivedAt || existing.jobStartedAt || existing.paymentStatus !== "pending") return res.status(409).json({ error: "This booking is no longer eligible for reassignment" });
    if (providerId === existing.providerId) return res.status(400).json({ error: "Choose a different provider" });
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    if (!provider || provider.role !== "provider" || provider.accountStatus !== "active" || provider.isDeactivated || provider.isBlocked || !provider.isVerified || provider.verificationStatus !== "approved" || !provider.isAvailable) {
      return res.status(400).json({ error: "The replacement provider is not active, approved, and available" });
    }
    const services = Array.isArray(provider.services) ? provider.services.map(String) : [];
    if (existing.categorySlug && !services.includes(existing.categorySlug)) return res.status(400).json({ error: "The replacement provider is not approved for this service" });
    const block = await getProviderActiveWorkBlock(providerId, { slot: existing });
    if (block.blocked) return res.status(409).json({ error: block.message || "The replacement provider is busy" });
    if (!(await providerScheduleAllows(providerId, existing.scheduledDate, existing.scheduledTime))) return res.status(400).json({ error: "The replacement provider is unavailable at the scheduled time" });
    const customerLat = Number(existing.customerLat ?? existing.pickedLat);
    const customerLng = Number(existing.customerLng ?? existing.pickedLng);
    if (Number.isFinite(customerLat) && Number.isFinite(customerLng) && !providerWithinRadius(provider, customerLat, customerLng).allowed) {
      return res.status(400).json({ error: "The booking address is outside the replacement provider's service radius" });
    }
    const admin = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx.update(bookingsTable).set({
        providerId, providerName: provider.name, providerPhone: provider.phone,
        ratePerHour: provider.ratePerHour || existing.ratePerHour, updatedAt: new Date(),
      }).where(and(eq(bookingsTable.id, bookingId), eq(bookingsTable.status, "pending"), eq(bookingsTable.providerId, existing.providerId))).returning();
      if (!row) return null;
      await tx.insert(bookingOperationsTable).values({
        id: generateId(), bookingId, adminId: req.user!.userId, adminName: admin?.name || "Athoo Admin",
        action: "reassigned", reason: reason.slice(0, 500), fromProviderId: existing.providerId, toProviderId: providerId,
        previousStatus: existing.status, nextStatus: row.status, metadata: { publicId: existing.publicId },
      });
      return row;
    });
    if (!updated) return res.status(409).json({ error: "Booking changed on another device. Refresh and try again." });
    await logAdminAction(req, "booking_reassigned_by_operations", "booking", bookingId, { reason, fromProviderId: existing.providerId, toProviderId: providerId });
    emitToUser(existing.providerId, "booking:cancelled", { booking: existing, reason: `Reassigned by Athoo: ${reason}` });
    emitToUser(providerId, "booking:new", { booking: updated });
    emitToUser(updated.customerId, "booking:updated", { booking: updated });
    await Promise.all([
      notifyUser({ userId: existing.providerId, title: "Booking reassigned", body: reason, type: "booking", link: `/bookings/${bookingId}`, data: { bookingId } }),
      notifyUser({ userId: providerId, title: "New booking assigned", body: `${updated.service} — ${reason}`, type: "booking", link: `/bookings/${bookingId}`, data: { bookingId } }),
      notifyUser({ userId: updated.customerId, title: "Provider updated", body: `${provider.name} is now assigned to your booking.`, type: "booking", link: `/bookings/${bookingId}`, data: { bookingId } }),
    ]).catch(() => undefined);
    return res.json({ booking: updated });
  } catch (error) {
    logger.error({ err: error }, "admin booking reassignment error");
    return res.status(500).json({ error: "Failed to reassign booking" });
  }
});

router.get("/settings", requirePermission("settings.read"), async (_req, res) => {
  try {
    const settings = await getPlatformSettings({ fresh: true });
    return res.json({ settings: { ...settings, effectiveCommissionLimit: currentCommissionLimit(settings) } });
  } catch (error) {
    logger.error({ err: error }, "admin settings error");
    return res.status(500).json({ error: "Failed to load settings" });
  }
});

router.patch("/settings", requirePermission("settings.write"), async (req: AuthRequest, res) => {
  try {
    const settings = await savePlatformSettings(req.body || {});
    await logAdminAction(req, "platform_settings_updated", "settings", undefined, { changedFieldCount: Object.keys(req.body || {}).length });
    const updateEvent = { resource: "settings", action: "updated" };
    emitToRole("customer", "admin:event", updateEvent);
    emitToRole("provider", "admin:event", updateEvent);
    return res.json({ settings: { ...settings, effectiveCommissionLimit: currentCommissionLimit(settings) } });
  } catch (error) {
    if (error instanceof PlatformSettingsValidationError) {
      return res.status(400).json({ error: error.message });
    }
    logger.error({ err: error }, "admin settings update error");
    return res.status(500).json({ error: "Failed to update settings" });
  }
});

router.get("/settings/maps/status", requirePermission("settings.read"), async (_req, res) => {
  try {
    const runtimeOverrides = await getRuntimeMapOverrides();
    const configuration = getMapProviderConfiguration(runtimeOverrides);
    const status = getMapConfigurationStatus(runtimeOverrides);
    return res.json({
      runtimeConfigurationEnabled: runtimeOverrides.enabled === true,
      configuration: {
        primaryProvider: configuration.primaryProvider,
        tileProvider: configuration.tileProvider,
        searchProvider: configuration.searchProvider,
        reverseProvider: configuration.reverseProvider,
        directionsProvider: configuration.directionsProvider,
        fallbackEnabled: configuration.fallbackEnabled,
        searchFallbackProvider: configuration.searchFallbackProvider,
        reverseFallbackProvider: configuration.reverseFallbackProvider,
        directionsFallbackProvider: configuration.directionsFallbackProvider,
      },
      credentials: {
        tomtomConfigured: configuration.tomtom.apiKeyConfigured,
        mapboxConfigured: configuration.mapbox.tokenConfigured,
        customTileConfigured: configuration.custom.tileConfigured,
        customSearchConfigured: configuration.custom.searchConfigured,
        customReverseConfigured: configuration.custom.reverseConfigured,
        customDirectionsConfigured: configuration.custom.directionsConfigured,
      },
      status,
      providers: {
        registered: registeredMapProviders(),
        tile: ["tomtom", "mapbox", "custom", "openstreetmap", "disabled"],
        search: ["tomtom", "mapbox", "photon", "nominatim", "custom", "disabled"],
        reverse: ["tomtom", "mapbox", "photon", "nominatim", "custom", "disabled"],
        directions: ["tomtom", "mapbox", "osrm", "custom", "disabled"],
      },
    });
  } catch (error) {
    logger.error({ err: error }, "admin map configuration status error");
    return res.status(500).json({ error: "Failed to load map configuration status" });
  }
});

router.get("/settings/integrations/status", requirePermission("settings.read"), async (_req, res) => {
  try {
    const [communicationOverrides, runtimeMapOverrides, otpDelivery] = await Promise.all([
      getRuntimeCommunicationOverrides(),
      getRuntimeMapOverrides(),
      getOtpDeliveryConfigurationStatus(),
    ]);
    const emailOverride = runtimeProviderValue(communicationOverrides.enabled, communicationOverrides.emailProvider);
    const pushOverride = runtimeProviderValue(communicationOverrides.enabled, communicationOverrides.pushProvider);
    const email = getEmailConfigurationStatus(emailOverride);
    const push = getPushConfigurationStatus(pushOverride);
    const storage = getStorageConfigurationStatus();
    const infrastructure = getInfrastructureProviderStatus();
    const calls = infrastructure.calls;
    const maps = getMapConfigurationStatus(runtimeMapOverrides);
    const queue = queueStats();
    const cache = infrastructure.cache;
    const uploadScanner = getUploadScannerStatus();
    const uploadMaintenance = uploadSecurityMaintenanceStats();

    return res.json({
      runtimeConfigurationEnabled: communicationOverrides.enabled === true,
      integrations: {
        maps: {
          provider: maps.provider,
          configured: maps.configured,
          productionSafe: maps.productionSafe,
          runtimeSwitchable: true,
          restartRequired: false,
        },
        email: {
          provider: email.configuredProvider,
          adapter: email.provider,
          configured: email.configured,
          runtimeSwitchable: true,
          restartRequired: false,
          credentials: {
            smtpHostConfigured: email.hostConfigured,
            smtpUserConfigured: email.userConfigured,
            smtpPasswordConfigured: email.passwordConfigured,
            httpEndpointConfigured: email.endpointConfigured,
            httpAuthConfigured: email.authConfigured,
            fromConfigured: email.fromConfigured,
          },
        },
        push: {
          provider: push.configuredProvider,
          adapter: push.provider,
          configured: push.configured,
          runtimeSwitchable: true,
          restartRequired: false,
          credentials: {
            endpointConfigured: push.endpointConfigured,
            expoAccessTokenConfigured: push.accessTokenConfigured,
            httpAuthConfigured: push.httpAuthConfigured,
          },
        },
        otp: {
          provider: otpDelivery.requestedChannels.join(","),
          configured: otpDelivery.configured,
          runtimeSwitchable: false,
          restartRequired: true,
          configuredChannels: otpDelivery.configuredChannels,
        },
        storage: {
          provider: storage.provider,
          adapter: storage.adapter,
          configured: storage.configured,
          productionSafe: storage.productionSafe,
          runtimeSwitchable: storage.runtimeSwitchable,
          restartRequired: storage.restartRequired,
          migrationRequired: storage.migrationRequired,
          credentials: {
            endpointConfigured: storage.endpointConfigured,
            accessKeyConfigured: storage.accessKeyConfigured,
            secretConfigured: storage.secretConfigured,
            bucketConfigured: storage.bucketConfigured,
            projectConfigured: storage.projectConfigured,
            credentialsConfigured: storage.credentialsConfigured,
          },
          error: storage.error,
        },
        uploadScanner: {
          provider: "external_https",
          mode: uploadScanner.mode,
          configured: uploadScanner.configured,
          productionSafe: uploadScanner.productionSafe,
          uploadsPaused: uploadScanner.uploadsPaused,
          temporaryBypass: uploadScanner.temporaryBypass,
          runtimeSwitchable: false,
          restartRequired: true,
        },
        uploadSecurityMaintenance: {
          provider: "built_in",
          configured: true,
          productionSafe: uploadMaintenance.lastError === null,
          runtimeSwitchable: false,
          restartRequired: true,
          running: uploadMaintenance.running,
          lastRunAt: uploadMaintenance.lastRunAt,
          lastExpiredCount: uploadMaintenance.lastExpiredCount,
          lastCleanupCount: uploadMaintenance.lastCleanupCount,
          error: uploadMaintenance.lastError,
        },
        calls: {
          provider: calls.provider,
          configured: calls.productionReady,
          productionSafe: calls.productionReady,
          runtimeSwitchable: false,
          restartRequired: true,
        },
        queue: {
          provider: queue.activeProvider,
          requestedProvider: queue.requestedProvider,
          configured: queue.configured === true && queue.accepting === true,
          productionSafe: queue.productionSafe,
          durable: queue.durable,
          runtimeSwitchable: false,
          restartRequired: true,
          drainRequired: true,
          error: queue.lastError,
        },
        cache: {
          provider: cache.provider,
          requestedProvider: cache.requestedProvider,
          configured: cache.configured,
          productionSafe: cache.productionSafe,
          adapterImplemented: cache.adapterImplemented,
          sharedAcrossInstances: cache.sharedAcrossInstances,
          horizontalScaleSafe: cache.horizontalScaleSafe,
          runtimeSwitchable: false,
          restartRequired: true,
          drainRequired: false,
          error: cache.error,
        },
      },
      providers: {
        email: ["smtp", "http_json", "disabled"],
        push: ["expo", "http_json", "disabled"],
        storage: ["r2", "s3", "minio", "wasabi", "backblaze_b2", "digitalocean_spaces", "custom_s3", "gcs", "local-development"],
        uploadScanner: ["external_https"],
        otp: ["whatsapp_cloud", "email", "http_sms"],
        calls: ["webrtc", "webrtc-turn", "webrtc-stun", "audio-fallback"],
        queue: ["postgres"],
        cache: ["memory", "disabled"],
        reservedCacheAdapters: ["redis"],
      },
      notes: {
        runtimeSwitching: "Email and push may be switched at runtime after their credentials are configured in the deployment secret manager.",
        restartRequired: "Storage, upload scanning, queue, cache, OTP channel order, and call infrastructure remain deployment settings because changing them can affect durable state or active sessions. Storage changes use standard adapters and require a restart plus migration verification, not source-code changes.",
        cacheScaling: "Memory cache is supported for one API instance. Redis is reserved but intentionally fails closed until a shared adapter is implemented and every cache consumer is migrated.",
      },
    });
  } catch (error) {
    logger.error({ err: error }, "admin integration configuration status error");
    return res.status(500).json({ error: "Failed to load integration configuration status" });
  }
});

// Failed job payloads and raw provider errors are intentionally not exposed.
router.get("/settings/integrations/queue/dead-letters", requirePermission("settings.read"), async (req: AuthRequest, res) => {
  const parse = (value: unknown, fallback: number) => value === undefined ? fallback :
    typeof value === "string" && /^\d{1,5}$/.test(value) ? Number(value) : NaN;
  const limit = parse(req.query.limit, 50), offset = parse(req.query.offset, 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 10_000) {
    return res.status(400).json({ error: "Invalid dead-letter pagination" });
  }
  try {
    return res.json({ jobs: await listFailedJobs(limit, offset), limit, offset });
  } catch (error) {
    logger.error({ err: error }, "failed job listing unavailable");
    return res.status(503).json({ error: "Failed job listing is temporarily unavailable" });
  }
});

router.post("/settings/integrations/queue/dead-letters/:id/replay", requireSuperAdmin, requirePermission("settings.write"), async (req: AuthRequest, res) => {
  const id = req.params.id;
  const body = req.body;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ||
      !body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "confirm" && key !== "reason") ||
      body.confirm !== true || !replayReasons.includes(body.reason as ReplayReason)) {
    return res.status(400).json({ error: "Explicit confirmation and a supported replay reason are required" });
  }
  try {
    const replayed = await replayFailedJob(id, req.user!.userId, body.reason, typeof req.id === "string" ? req.id : undefined);
    if (!replayed) return res.status(409).json({ error: "This job is not eligible for automatic replay. Review its delivery status first." });
    return res.json({ ok: true, status: "pending" });
  } catch (error) {
    logger.error({ err: error, jobId: id }, "failed job replay unavailable");
    return res.status(503).json({ error: "Job replay is temporarily unavailable" });
  }
});

router.post("/settings/integrations/storage/test", requirePermission("settings.write"), async (req: AuthRequest, res) => {
  try {
    const result = await testConfiguredStorageProvider();
    await logAdminAction(req, "storage_provider_connectivity_tested", "settings", undefined, {
      provider: result.provider,
      adapter: result.adapter,
      ok: result.ok,
      latencyMs: result.latencyMs,
    });
    return res.status(result.ok ? 200 : 502).json(result);
  } catch (error) {
    logger.warn({ err: error }, "admin storage provider connectivity test failed");
    return res.status(502).json({
      ok: false,
      error: error instanceof Error ? error.message : "Storage provider test failed",
    });
  }
});

router.post("/settings/integrations/upload-scanner/test", requirePermission("settings.write"), async (req: AuthRequest, res) => {
  try {
    const result = await testConfiguredUploadScanner();
    await logAdminAction(req, "upload_scanner_connectivity_tested", "settings", undefined, {
      ok: result.ok,
      configured: result.configured,
      productionSafe: result.productionSafe,
      scanner: result.scanner,
      latencyMs: result.latencyMs,
      error: result.error,
    });
    return res.status(result.ok ? 200 : 502).json(result);
  } catch (error) {
    logger.warn({ err: error }, "admin upload scanner connectivity test failed");
    return res.status(502).json({
      ok: false,
      error: "Upload scanner connectivity test failed",
    });
  }
});

router.post("/settings/maps/test", requirePermission("settings.write"), async (req: AuthRequest, res) => {
  try {
    const runtimeOverrides = await getRuntimeMapOverrides();
    const configuration = getMapProviderConfiguration(runtimeOverrides);
    const status = getMapConfigurationStatus(runtimeOverrides);
    const result: Record<string, unknown> = {
      configuration: {
        tileProvider: configuration.tileProvider,
        searchProvider: configuration.searchProvider,
        reverseProvider: configuration.reverseProvider,
        directionsProvider: configuration.directionsProvider,
      },
      tile: { ok: false, skipped: true },
      search: { ok: false, skipped: true },
      reverse: { ok: false, skipped: true },
      directions: { ok: false, skipped: true },
    };

    if (status.configured) {
      const startedAt = Date.now();
      try {
        const upstream = await fetchWithTimeout(
          buildMapTileUpstreamUrl(10, 720, 410, runtimeOverrides),
          { headers: { Accept: "image/png,image/webp,image/jpeg,*/*" } },
          8_000,
        );
        const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
        await discardUpstreamBody(upstream);
        result.tile = {
          ok: upstream.ok && contentType.startsWith("image/"),
          skipped: false,
          upstreamStatus: upstream.status,
          contentType,
          latencyMs: Date.now() - startedAt,
        };
      } catch (error) {
        result.tile = { ok: false, skipped: false, latencyMs: Date.now() - startedAt, error: error instanceof Error ? error.name : "request_failed" };
      }
    }

    const searchProvider = getMapOperationProvider(configuration.searchProvider);
    if (searchProvider?.search) {
      const startedAt = Date.now();
      const results = await searchProvider.search({
        query: "Faisal Mosque Islamabad",
        limit: 3,
        bias: { lat: 33.7295, lng: 73.0372 },
      });
      result.search = { ok: results.length > 0, skipped: false, resultCount: results.length, latencyMs: Date.now() - startedAt };
    }

    const reverseProvider = getMapOperationProvider(configuration.reverseProvider);
    if (reverseProvider?.reverse) {
      const startedAt = Date.now();
      const address = await reverseProvider.reverse({ lat: 33.7295, lng: 73.0372 });
      result.reverse = { ok: Boolean(address), skipped: false, latencyMs: Date.now() - startedAt };
    }

    const directionsProvider = getMapOperationProvider(configuration.directionsProvider);
    if (directionsProvider?.directions) {
      const startedAt = Date.now();
      const route = await directionsProvider.directions({
        originLat: 33.6844,
        originLng: 73.0479,
        destLat: 33.7295,
        destLng: 73.0372,
      });
      result.directions = {
        ok: Boolean(route && route.polyline.length >= 2),
        skipped: false,
        pointCount: route?.polyline.length || 0,
        latencyMs: Date.now() - startedAt,
      };
    }

    await logAdminAction(req, "map_provider_runtime_tested", "settings", undefined, {
      tileProvider: configuration.tileProvider,
      searchProvider: configuration.searchProvider,
      reverseProvider: configuration.reverseProvider,
      directionsProvider: configuration.directionsProvider,
    });
    return res.json({ status, tests: result });
  } catch (error) {
    logger.warn({ err: error }, "admin map provider runtime test failed");
    return res.status(502).json({ error: "Map provider test failed" });
  }
});

router.get("/broadcast-templates", requirePermission("broadcasts.read"), async (_req, res) => {
  try {
    const templates = await db
      .select({
        id: notificationTemplatesTable.id,
        key: notificationTemplatesTable.key,
        name: notificationTemplatesTable.name,
        subject: notificationTemplatesTable.subject,
        body: notificationTemplatesTable.body,
        targetAudience: notificationTemplatesTable.targetAudience,
      })
      .from(notificationTemplatesTable)
      .where(and(eq(notificationTemplatesTable.channel, "push"), eq(notificationTemplatesTable.isActive, true)))
      .orderBy(notificationTemplatesTable.name);
    return res.json({ templates });
  } catch (error) {
    logger.error({ err: error }, "admin broadcast templates error");
    return res.status(500).json({ error: "Failed to load broadcast templates" });
  }
});

router.get("/broadcasts", requirePermission("broadcasts.read"), async (_req, res) => {
  try {
    const broadcasts = await db
      .select()
      .from(adminBroadcastsTable)
      .orderBy(desc(adminBroadcastsTable.createdAt));

    return res.json({ broadcasts });
  } catch (error) {
    logger.error({ err: error }, "admin broadcasts error");
    return res.status(500).json({ error: "Failed to load broadcasts" });
  }
});

router.post("/broadcasts", requirePermission("broadcasts.write"), async (req: AuthRequest, res) => {
  try {
    const { title, message, audience, targetUserIds } = req.body as {
      title?: string;
      message?: string;
      audience?: string;
      targetUserIds?: string[];
    };

    if (!title?.trim() || !message?.trim()) {
      return res.status(400).json({ error: "Title and message are required" });
    }

    const adminUser = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });

    const normalizedUserIds = Array.isArray(targetUserIds)
      ? Array.from(new Set(targetUserIds.map((v) => String(v).trim()).filter(Boolean)))
      : [];

    const normalizedAudience = String(audience || "all").trim().toLowerCase();
    const allowedAudiences = new Set(["all", "customers", "providers"]);
    if (normalizedUserIds.length === 0 && !allowedAudiences.has(normalizedAudience)) {
      return res.status(400).json({
        error: "Audience must be all, customers, or providers",
        code: "INVALID_BROADCAST_AUDIENCE",
      });
    }

    const resolvedAudience = normalizedUserIds.length > 0 ? "specific" : normalizedAudience;

    const broadcast = {
      id: generateId(),
      title: title.trim(),
      message: message.trim(),
      audience: resolvedAudience,
      createdBy: req.user!.userId,
      createdByName: adminUser?.name || "Admin",
      createdAt: new Date(),
    };

    await db.insert(adminBroadcastsTable).values(broadcast);

    // Persist as in-app notifications for the targeted audience.
    const audienceCondition = broadcast.audience === "customers"
      ? eq(usersTable.role, "customer")
      : broadcast.audience === "providers"
        ? eq(usersTable.role, "provider")
        : inArray(usersTable.role, ["customer", "provider"]);
    const targetUsers = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(and(
        normalizedUserIds.length > 0 ? inArray(usersTable.id, normalizedUserIds) : audienceCondition,
        inArray(usersTable.role, ["customer", "provider"]),
        eq(usersTable.isBlocked, false),
        eq(usersTable.isDeactivated, false),
      ));

    // Platform announcements are general notifications, not customer job
    // broadcasts. They must open the recipient's Notifications screen rather
    // than the provider job-broadcast screen.
    const delivery = await notifyUsers(
      targetUsers.map((u) => u.id),
      {
        title: broadcast.title,
        body: broadcast.message,
        type: "system",
        link: "/notifications",
        data: {
          broadcastId: broadcast.id,
          audience: broadcast.audience,
          source: "admin_broadcast",
        },
      },
    );

    await db
      .update(adminBroadcastsTable)
      .set({ sentCount: delivery.created })
      .where(eq(adminBroadcastsTable.id, broadcast.id));

    await logAdminAction(req, "broadcast_sent", "broadcast", broadcast.id, {
      audience: broadcast.audience,
      targetUserCount: targetUsers.length,
      delivery,
    });

    return res.json({
      broadcast: { ...broadcast, sentCount: delivery.created },
      delivery,
    });
  } catch (error) {
    logger.error({ err: error }, "admin broadcast create error");
    return res.status(500).json({ error: "Failed to create broadcast" });
  }
});

router.patch("/users/:id/availability", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const providerId = String(req.params.id);
    const isAvailable = Boolean(req.body?.isAvailable);
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 3) return res.status(400).json({ error: "An operational reason is required" });
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    if (isAvailable) {
      if (
        provider.isBlocked ||
        provider.isDeactivated ||
        !provider.isVerified ||
        provider.verificationStatus !== "approved" ||
        provider.documentSuspendedAt ||
        provider.documentComplianceStatus === "suspended"
      ) {
        return res.status(409).json({ error: "Provider is not eligible to be forced online until account and document verification are active" });
      }
      const active = await getProviderActiveWorkBlock(providerId);
      if (active.blocked) return res.status(409).json({ error: active.message || "Provider has active work" });
    }
    await db.update(usersTable).set({ isAvailable, updatedAt: new Date() }).where(eq(usersTable.id, providerId));
    const updated = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    emitToUser(providerId, "provider:availability", { isAvailable, reason: "admin_override" });
    await notifyUser({
      userId: providerId,
      title: isAvailable ? "Availability enabled" : "Availability disabled",
      body: reason,
      type: "system",
      link: "/provider/dashboard",
      data: { isAvailable, source: "admin" },
    }).catch(() => undefined);
    await logAdminAction(req, "provider_availability_overridden", "user", providerId, { isAvailable, reason, providerName: provider.name });
    return res.json({ user: safeUserAllowlist(updated) });
  } catch (error) {
    logger.error({ err: error }, "provider availability override error");
    return res.status(500).json({ error: "Failed to update provider availability" });
  }
});

router.get("/users/:id/availability-policy", requirePermission("users.read"), async (req: AuthRequest, res) => {
  const providerId = String(req.params.id);
  const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
  if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
  return res.json({ maxTravelDistanceKm: provider.maxTravelDistanceKm || 15, schedule: await getProviderSchedule(providerId) });
});

router.patch("/users/:id/availability-policy", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const providerId = String(req.params.id);
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 3) return res.status(400).json({ error: "An operational reason is required" });
    const radius = validateTravelRadius(req.body?.maxTravelDistanceKm);
    if (!radius) return res.status(400).json({ error: "Service radius must be between 1 and 100 km" });
    const checked = validateProviderSchedule(req.body?.schedule);
    if (!checked.schedule) return res.status(400).json({ error: checked.error });
    await db.transaction(async (tx) => {
      await tx.update(usersTable).set({ maxTravelDistanceKm: radius, updatedAt: new Date() }).where(eq(usersTable.id, providerId));
    });
    await saveProviderSchedule(providerId, checked.schedule);
    await logAdminAction(req, "provider_availability_policy_updated", "user", providerId, { radius, reason, providerName: provider.name });
    emitToUser(providerId, "provider:availability", { isAvailable: provider.isAvailable, reason: "policy_updated" });
    await notifyUser({ userId: providerId, title: "Availability settings updated", body: reason, type: "system", link: "/provider/availability", data: { radius } }).catch(() => undefined);
    return res.json({ maxTravelDistanceKm: radius, schedule: checked.schedule });
  } catch (error) {
    logger.error({ err: error }, "provider availability policy update error");
    return res.status(500).json({ error: "Failed to update availability policy" });
  }
});

router.patch("/users/:id/block", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const providerId = String(req.params.id);
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 3) return res.status(400).json({ error: "A block reason is required" });
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    await db.update(usersTable).set({ isBlocked: true, blockedReason: reason, isAvailable: false, updatedAt: new Date() }).where(eq(usersTable.id, providerId));
    await revokeAllUserSessions(providerId, "provider_blocked_by_admin");
    emitToUser(providerId, "provider:availability", { isAvailable: false, reason: "admin_block" });
    await notifyUser({ userId: providerId, title: "Provider account blocked", body: reason, type: "system", link: "/provider/profile", data: { source: "admin" }, email: { category: "security", templateKey: "account_status", variables: { status: "blocked", reason } } }).catch(() => undefined);
    const updated = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    await logAdminAction(req, "provider_blocked", "user", providerId, { reason, providerName: provider.name });
    return res.json({ user: safeUserAllowlist(updated) });
  } catch (e) {
    logger.error({ err: e }, "provider block error");
    return res.status(500).json({ error: "Failed to block provider" });
  }
});

router.patch("/users/:id/unblock", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const providerId = String(req.params.id);
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 3) return res.status(400).json({ error: "An unblock reason is required" });
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    await db.update(usersTable).set({ isBlocked: false, blockedReason: null, isAvailable: false, updatedAt: new Date() }).where(eq(usersTable.id, providerId));
    await notifyUser({ userId: providerId, title: "Provider account unblocked", body: reason, type: "system", link: "/provider/profile", data: { source: "admin" }, email: { category: "security", templateKey: "account_status", variables: { status: "active", reason } } }).catch(() => undefined);
    const updated = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    await logAdminAction(req, "provider_unblocked", "user", providerId, { reason, providerName: provider.name });
    return res.json({ user: safeUserAllowlist(updated) });
  } catch (e) {
    logger.error({ err: e }, "provider unblock error");
    return res.status(500).json({ error: "Failed to unblock provider" });
  }
});

router.get("/verification/providers", requirePermission("verification.read"), async (req, res) => {
  try {
    const validStatuses = ["pending", "in_process", "approved", "rejected"] as const;
    const requestedStatus = typeof req.query.status === "string" ? req.query.status : "pending";
    const status = validStatuses.includes(requestedStatus as (typeof validStatuses)[number])
      ? requestedStatus
      : "pending";
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;

    const baseWhere = and(
      eq(usersTable.role, "provider"),
      eq(usersTable.isDeactivated, false),
    );
    const pageWhere = and(
      baseWhere,
      eq(usersTable.verificationStatus, status),
    );

    const [rows, total, statsRows] = await Promise.all([
      db.select()
        .from(usersTable)
        .where(pageWhere)
        .orderBy(desc(usersTable.joinedAt))
        .limit(limit)
        .offset(offset),
      db.$count(usersTable, pageWhere),
      db.select({
        pending: sql<number>`count(*) filter (where ${usersTable.verificationStatus} = 'pending')::int`,
        inProcess: sql<number>`count(*) filter (where ${usersTable.verificationStatus} = 'in_process')::int`,
        approved: sql<number>`count(*) filter (where ${usersTable.verificationStatus} = 'approved')::int`,
        rejected: sql<number>`count(*) filter (where ${usersTable.verificationStatus} = 'rejected')::int`,
      })
        .from(usersTable)
        .where(baseWhere),
    ]);

    const stats = statsRows[0] || { pending: 0, inProcess: 0, approved: 0, rejected: 0 };
    return res.json({
      users: rows.map(safeUserAllowlist),
      total: Number(total || 0),
      page,
      limit,
      stats: {
        pending: Number(stats.pending || 0),
        in_process: Number(stats.inProcess || 0),
        approved: Number(stats.approved || 0),
        rejected: Number(stats.rejected || 0),
      },
    });
  } catch (error) {
    logger.error({ err: error }, "admin verification providers error");
    return res.status(500).json({ error: "Failed to load provider verification queue" });
  }
});

router.patch("/users/:id/verify", requirePermission("verification.write"), async (_req, res) => {
  return res.status(410).json({ error: "Legacy verification toggle is disabled. Use the document-aware verification-status workflow." });
});

// Full verification status: pending | in_process | approved | rejected, with optional note
router.patch("/users/:id/verification-status", requirePermission("verification.write"), async (req: AuthRequest, res) => {
  try {
    const { status, note } = req.body as { status?: string; note?: string };
    const valid = ["pending", "in_process", "approved", "rejected"];
    if (!status || !valid.includes(status)) return res.status(400).json({ error: `status must be one of ${valid.join(", ")}` });
    const target = await db.query.usersTable.findFirst({ where: eq(usersTable.id, String(req.params.id)) });
    if (!target || target.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    if (status === "rejected" && !note?.trim()) return res.status(400).json({ error: "A rejection reason is required" });
    if (status === "approved") {
      if (target.documentSuspendedAt || target.documentComplianceStatus === "suspended") {
        return res.status(409).json({
          error: "This provider is paused for expired documents. Review and approve the replacement requests before reactivating verification.",
          code: "DOCUMENT_RENEWAL_REQUIRED",
        });
      }
      const requiredTypes = ["cnic_front", "cnic_back", "selfie", "police"];
      const docs = await db.select().from(providerDocumentsTable).where(eq(providerDocumentsTable.providerId, target.id));
      const incomplete = requiredTypes.filter((type) => !docs.some((doc) => doc.type === type && doc.status === "approved"));
      if (incomplete.length) return res.status(409).json({ error: `Required documents are missing or not approved: ${incomplete.join(", ")}` });
    }
    await db.update(usersTable).set({
      verificationStatus: status,
      verificationNote: note?.trim() || null,
      isVerified: status === "approved",
      isAvailable: status === "approved" ? target.isAvailable : false,
      updatedAt: new Date(),
    }).where(eq(usersTable.id, target.id));
    if (status !== "approved") emitToUser(target.id, "provider:availability", { isAvailable: false, reason: "verification_status" });
    await notifyUser({
      userId: target.id,
      title: status === "approved" ? "You're verified!" : status === "rejected" ? "Verification rejected" : "Verification update",
      body: status === "approved" ? "Your provider account has been approved. You can now receive jobs." : status === "rejected" ? note!.trim() : (note?.trim() || `Your verification status is now: ${status.replace("_", " ")}`),
      type: "system",
      link: "/provider/verification-documents",
      data: { verificationStatus: status },
    }).catch(() => undefined);
    const updated = await db.query.usersTable.findFirst({ where: eq(usersTable.id, target.id) });
    if (updated?.email) {
      const emailBody = renderVerificationEmail(status, updated.name || "Provider", note?.trim());
      sendEmail({ to: updated.email, subject: emailBody.subject, html: emailBody.html, text: emailBody.text }).catch(() => undefined);
    }
    await logAdminAction(req, "provider_verification_status_updated", "user", target.id, { status, note: note?.trim(), providerName: target.name });
    return res.json({ user: safeUserAllowlist(updated) });
  } catch (e) {
    logger.error({ err: e }, "verification status error");
    return res.status(500).json({ error: "Failed to update verification status" });
  }
});

router.get("/users/:id/documents", requirePermission("verification.read"), async (req, res) => {
  try {
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, String(req.params.id)) });
    if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    const docs = await db.select().from(providerDocumentsTable).where(eq(providerDocumentsTable.providerId, provider.id)).orderBy(desc(providerDocumentsTable.createdAt));
    return res.json({ documents: docs });
  } catch (e) {
    return res.status(500).json({ error: "Failed to load documents" });
  }
});

router.patch("/documents/:docId", requirePermission("verification.write"), async (req: AuthRequest, res) => {
  try {
    const { status, rejectionNote } = req.body as { status?: string; rejectionNote?: string };
    const valid = ["pending", "approved", "rejected"];
    if (!status || !valid.includes(status)) return res.status(400).json({ error: `status must be one of ${valid.join(", ")}` });
    if (status === "rejected" && !rejectionNote?.trim()) return res.status(400).json({ error: "A document rejection reason is required" });
    const existingDoc = await db.query.providerDocumentsTable.findFirst({ where: eq(providerDocumentsTable.id, req.params.docId) });
    if (!existingDoc) return res.status(404).json({ error: "Document not found" });
    await db.transaction(async (tx) => {
      await tx.update(providerDocumentsTable).set({ status, rejectionNote: status === "rejected" ? rejectionNote!.trim() : null, reviewedBy: req.user!.userId, reviewedAt: new Date(), updatedAt: new Date() }).where(eq(providerDocumentsTable.id, existingDoc.id));
      if (status === "rejected") {
        await tx.update(usersTable).set({ isVerified: false, verificationStatus: "rejected", verificationNote: rejectionNote!.trim(), isAvailable: false, updatedAt: new Date() }).where(eq(usersTable.id, existingDoc.providerId));
      }
    });
    if (status === "rejected") {
      emitToUser(existingDoc.providerId, "provider:availability", { isAvailable: false, reason: "document_rejected" });
      await notifyUser({ userId: existingDoc.providerId, title: "Verification document rejected", body: rejectionNote!.trim(), type: "system", link: "/provider/verification-documents", data: { documentType: existingDoc.type } }).catch(() => undefined);
    }
    const doc = await db.query.providerDocumentsTable.findFirst({ where: eq(providerDocumentsTable.id, existingDoc.id) });
    await logAdminAction(req, "provider_document_reviewed", "provider_document", existingDoc.id, { status, rejectionNote: rejectionNote?.trim(), docType: existingDoc.type, providerId: existingDoc.providerId });
    return res.json({ document: doc });
  } catch (e) {
    logger.error({ err: e }, "provider document review error");
    return res.status(500).json({ error: "Failed to update document" });
  }
});

router.patch("/users/:id/deactivate", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const providerId = String(req.params.id);
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 3) return res.status(400).json({ error: "A deactivation reason is required" });
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    await db.update(usersTable).set({ isDeactivated: true, isAvailable: false, updatedAt: new Date() }).where(eq(usersTable.id, providerId));
    await revokeAllUserSessions(providerId, "provider_deactivated_by_admin");
    emitToUser(providerId, "provider:availability", { isAvailable: false, reason: "admin_deactivate" });
    await notifyUser({ userId: providerId, title: "Provider account deactivated", body: reason, type: "system", link: "/provider/profile", data: { source: "admin" }, email: { category: "security", templateKey: "account_status", variables: { status: "deactivated", reason } } }).catch(() => undefined);
    const updated = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    await logAdminAction(req, "provider_deactivated", "user", providerId, { reason, providerName: provider.name });
    return res.json({ user: safeUserAllowlist(updated) });
  } catch (e) {
    return res.status(500).json({ error: "Failed to deactivate provider" });
  }
});

router.patch("/users/:id/reactivate", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const providerId = String(req.params.id);
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 3) return res.status(400).json({ error: "A reactivation reason is required" });
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    await db.update(usersTable).set({ isDeactivated: false, isAvailable: false, updatedAt: new Date() }).where(eq(usersTable.id, providerId));
    await notifyUser({ userId: providerId, title: "Provider account reactivated", body: reason, type: "system", link: "/provider/profile", data: { source: "admin" }, email: { category: "security", templateKey: "account_status", variables: { status: "active", reason } } }).catch(() => undefined);
    const updated = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    await logAdminAction(req, "provider_reactivated", "user", providerId, { reason, providerName: provider.name });
    return res.json({ user: safeUserAllowlist(updated) });
  } catch (e) {
    return res.status(500).json({ error: "Failed to reactivate provider" });
  }
});

router.post("/users/:id/revoke-sessions", requirePermission("users.write"), async (req: AuthRequest, res) => {
  const providerId = String(req.params.id);
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 3) return res.status(400).json({ error: "A session-revocation reason is required" });
  const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
  if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
  await revokeAllUserSessions(providerId, "provider_sessions_revoked_by_admin");
  await logAdminAction(req, "provider_sessions_revoked", "user", providerId, { reason, providerName: provider.name });
  return res.json({ success: true });
});

router.patch("/users/:id/profile", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const providerId = String(req.params.id);
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 3) return res.status(400).json({ error: "A profile-change reason is required" });
    const provider = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    if (!provider || provider.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    const name = req.body?.name === undefined ? provider.name : String(req.body.name || "").trim();
    const location = req.body?.location === undefined ? provider.location : String(req.body.location || "").trim() || null;
    const bio = req.body?.bio === undefined ? provider.bio : String(req.body.bio || "").trim() || null;
    if (name.length < 2 || name.length > 80) return res.status(400).json({ error: "Name must be between 2 and 80 characters" });
    if (location && location.length > 120) return res.status(400).json({ error: "Location must be 120 characters or fewer" });
    if (bio && bio.length > 500) return res.status(400).json({ error: "Bio must be 500 characters or fewer" });
    await db.update(usersTable).set({ name, location, bio, updatedAt: new Date() }).where(eq(usersTable.id, providerId));
    const updated = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
    if (updated) await propagateChatProfileIdentity(providerId, updated.name);
    await notifyUser({ userId: providerId, title: "Provider profile updated", body: reason, type: "system", link: "/provider/profile", data: { source: "admin" } }).catch(() => undefined);
    await logAdminAction(req, "provider_profile_updated", "user", providerId, { fields: ["name", "location", "bio"], reason, providerName: updated?.name });
    return res.json({ user: safeUserAllowlist(updated) });
  } catch (e) {
    logger.error({ err: e }, "admin provider profile update error");
    return res.status(500).json({ error: "Failed to update provider profile" });
  }
});

router.patch("/users/:id/notes", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const { notes } = req.body as { notes?: string };
    if (notes != null && (typeof notes !== "string" || notes.length > 10000)) {
      return res.status(400).json({ error: "Notes must be text of at most 10000 characters" });
    }
    const [updated] = await db.update(usersTable).set({
      adminNotes: notes || null,
      updatedAt: new Date(),
    }).where(and(eq(usersTable.id, String(req.params.id)), inArray(usersTable.role, ["customer", "provider"]))).returning();
    if (!updated) return res.status(404).json({ error: "User not found" });
    await logAdminAction(req, "user_notes_updated", "user", req.params.id, { userName: updated?.name });
    return res.json({ user: safeUserAllowlist(updated) });
  } catch (e) {
    return res.status(500).json({ error: "Failed to update notes" });
  }
});

// ─── Warn / Notice ─────────────────────────────────────────────────────────────
const WARN_KINDS = new Set(["warning", "notice"]);
router.post("/users/:id/warn", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const kind = String((req.body as any).kind || "warning").trim();
    const message = String((req.body as any).message || "").trim();
    if (!WARN_KINDS.has(kind)) {
      return res.status(400).json({ error: "kind must be 'warning' or 'notice'" });
    }
    if (!message || message.length > 1000) {
      return res.status(400).json({ error: "message required (max 1000 chars)" });
    }
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, String(req.params.id)) });
    if (!user || (user.role !== "customer" && user.role !== "provider")) return res.status(404).json({ error: "User not found" });

    const title = kind === "warning" ? "Official Warning from Athoo" : "Notice from Athoo Admin";
    await notifyUser({
      userId: user.id,
      title,
      body: message.slice(0, 500),
      type: "account",
      link: "/account",
      data: {
        kind,
        issuedByAdminId: req.user!.userId,
        issuedByAdminName: (req.user as any).name || null,
      },
    });
    try {
      await createAdminNotification({
        title: `${kind === "warning" ? "Warning" : "Notice"} issued to ${user.name}${user.publicId ? ` [${user.publicId}]` : ` [ID ${user.id}]`}`,
        message: `${(req.user as any).name || "An admin"} issued a ${kind} to ${user.name} (${user.role})${user.publicId ? ` [${user.publicId}]` : ` [ID ${user.id}]`}: ${message.slice(0, 300)}`,
        type: "users",
        link: `/users/${user.id}/activity`,
      });
    } catch (adminNotificationError) {
      logger.error({ err: adminNotificationError }, "warn admin notification error");
    }
    await logAdminAction(req, kind === "warning" ? "user_warned" : "user_notice_issued", "user", user.id, {
      userName: user.name,
      userPublicId: user.publicId,
      role: user.role,
      message: message.slice(0, 200),
    });
    return res.json({ ok: true, kind, deliveredTo: { userId: user.id, name: user.name, publicId: user.publicId } });
  } catch (e) {
    logger.error({ err: e }, "admin warn error");
    return res.status(500).json({ error: "Failed to deliver warning/notice" });
  }
});

router.patch("/users/:id/commission-limit", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  try {
    const limit = Number((req.body as any).commissionLimit);
    if (!Number.isInteger(limit) || limit < 100 || limit > 10_000_000) {
      return res.status(400).json({ error: "Valid commissionLimit required (min 100)" });
    }
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, String(req.params.id)) });
    if (!user || user.role !== "provider") return res.status(404).json({ error: "Provider not found" });
    const shouldBlock = sql<boolean>`((coalesce(${usersTable.pendingCommission}, 0) >= ${limit}
      AND NOT EXISTS (SELECT 1 FROM bookings WHERE provider_id = ${usersTable.id} AND status IN ('started', 'in_progress')))
      OR (${usersTable.blockedReason} = ${COMMISSION_LIMIT_REASON} AND coalesce(${usersTable.pendingCommission}, 0) > 0)) IS TRUE`;
    await db.update(usersTable).set({
      commissionLimit: limit,
      isAvailable: sql<boolean>`CASE WHEN ${shouldBlock} THEN FALSE ELSE ${usersTable.isAvailable} END`,
      isBlocked: sql<boolean>`CASE WHEN ${usersTable.isBlocked} IS TRUE AND ${usersTable.blockedReason} IS DISTINCT FROM ${COMMISSION_LIMIT_REASON} THEN TRUE ELSE ${shouldBlock} END`,
      blockedReason: sql<string | null>`CASE WHEN ${usersTable.isBlocked} IS TRUE AND ${usersTable.blockedReason} IS DISTINCT FROM ${COMMISSION_LIMIT_REASON} THEN ${usersTable.blockedReason} WHEN ${shouldBlock} THEN ${COMMISSION_LIMIT_REASON} ELSE NULL END`,
      updatedAt: new Date(),
    }).where(and(eq(usersTable.id, String(req.params.id)), eq(usersTable.role, "provider")));
    const updated = await db.query.usersTable.findFirst({ where: eq(usersTable.id, String(req.params.id)) });
    await logAdminAction(req, "user_commission_limit_updated", "user", req.params.id, { commissionLimit: limit, userName: user.name });
    return res.json({ user: safeUserAllowlist(updated) });
  } catch (e) {
    return res.status(500).json({ error: "Failed to update commission limit" });
  }
});

router.patch("/users/:id/mark-commission-paid", requirePermission("finance.write"), async (_req, res) => {
  return res.status(410).json({ error: "Direct commission clearing is disabled. Review and approve submitted payment evidence instead." });
});

router.get("/support", requirePermission("complaints.read"), async (req, res) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 120);
    const status = String(req.query.status || "all");
    const priority = String(req.query.priority || "all");
    const focus = String(req.query.focus || "").trim();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;
    const from = typeof req.query.from === "string" && req.query.from ? new Date(`${req.query.from}T00:00:00.000Z`) : null;
    const to = typeof req.query.to === "string" && req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;
    const validStatuses = new Set(["all", "unresolved", "open", "in_progress", "resolved", "closed"]);
    const validPriorities = new Set(["all", "urgent", "high", "normal", "low"]);
    if (!validStatuses.has(status)) return res.status(400).json({ error: "Invalid support status" });
    if (!validPriorities.has(priority)) return res.status(400).json({ error: "Invalid support priority" });

    const publicIdMatches = q
      ? await db.select({ id: usersTable.id }).from(usersTable).where(ilike(usersTable.publicId, `%${q}%`)).limit(200)
      : [];
    const publicIdUserIds = publicIdMatches.map((row) => row.id);
    const conditions: any[] = [];
    if (focus) {
      conditions.push(eq(supportTicketsTable.id, focus));
    } else {
      if (status === "unresolved") conditions.push(unresolvedSupportTicket);
      else if (status !== "all") conditions.push(eq(supportTicketsTable.status, status));
      if (priority !== "all") conditions.push(eq(supportTicketsTable.priority, priority));
      if (from && !Number.isNaN(from.getTime())) conditions.push(gte(supportTicketsTable.createdAt, from));
      if (to && !Number.isNaN(to.getTime())) conditions.push(lte(supportTicketsTable.createdAt, to));
      if (q) {
        const like = `%${q}%`;
        conditions.push(or(
          ilike(supportTicketsTable.subject, like),
          ilike(supportTicketsTable.message, like),
          ilike(supportTicketsTable.userName, like),
          ilike(supportTicketsTable.userPhone, like),
          eq(supportTicketsTable.id, q),
          eq(supportTicketsTable.bookingId, q),
          ...(publicIdUserIds.length ? [inArray(supportTicketsTable.userId, publicIdUserIds)] : []),
        ));
      }
    }

    const whereClause = conditions.length ? and(...conditions) : undefined;
    const [tickets, total, statsRows] = await Promise.all([
      db
        .select()
        .from(supportTicketsTable)
        .where(whereClause)
        .orderBy(desc(supportTicketsTable.createdAt))
        .limit(focus ? 1 : limit)
        .offset(focus ? 0 : offset),
      db.$count(supportTicketsTable, whereClause),
      db.select({
        open: sql<number>`count(*) filter (where ${supportTicketsTable.status} = 'open')::int`,
        inProgress: sql<number>`count(*) filter (where ${supportTicketsTable.status} = 'in_progress')::int`,
        urgent: sql<number>`count(*) filter (where ${supportTicketsTable.priority} = 'urgent' and ${supportTicketsTable.status} not in ('resolved','closed'))::int`,
        resolved: sql<number>`count(*) filter (where ${supportTicketsTable.status} in ('resolved','closed'))::int`,
      }).from(supportTicketsTable),
    ]);

    const assignedIds = [...new Set(tickets.map((ticket) => ticket.assignedTo).filter((id): id is string => Boolean(id)))];
    const ticketUserIds = [...new Set(tickets.map((ticket) => ticket.userId).filter(Boolean))];
    const peopleIds = [...new Set([...assignedIds, ...ticketUserIds])];
    const people = peopleIds.length
      ? await db.select({ id: usersTable.id, name: usersTable.name, publicId: usersTable.publicId }).from(usersTable).where(inArray(usersTable.id, peopleIds))
      : [];
    const peopleMap = new Map(people.map((person) => [person.id, person]));

    const stats = statsRows[0] || { open: 0, inProgress: 0, urgent: 0, resolved: 0 };
    return res.json({
      tickets: tickets.map((ticket) => ({
        ...ticket,
        userPublicId: peopleMap.get(ticket.userId)?.publicId || null,
        assignedToName: ticket.assignedTo ? peopleMap.get(ticket.assignedTo)?.name || null : null,
      })),
      total: Number(total || 0),
      page,
      limit,
      stats: {
        open: Number(stats.open || 0),
        inProgress: Number(stats.inProgress || 0),
        urgent: Number(stats.urgent || 0),
        resolved: Number(stats.resolved || 0),
      },
    });
  } catch (e) {
    logger.error({ err: e }, "admin support tickets error");
    return res.status(500).json({ error: "Failed to load support tickets" });
  }
});

function supportMutationBusy(error: unknown, res: Response): boolean {
  if (!["55P03", "40P01"].includes(postgresFailure(error).code)) return false;
  res.status(503).set("Retry-After", "2").json({ error: "Support ticket is busy. Try again.", code: "SUPPORT_BUSY" });
  return true;
}

router.patch("/support/:id/status", requirePermission("complaints.write"), async (req: AuthRequest, res) => {
  const input = parseSupportStatusPatch(req.body);
  if (!input) return res.status(400).json({ error: "Select a valid status or priority. A clear resolution note of at least 10 characters is required (maximum 4,000)." });
  try {
    const ticketId = String(req.params.id);
    const { status, priority, adminNotes, resolutionNote } = input;
    const ticket = await db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
      const [existing] = await tx.select().from(supportTicketsTable).where(eq(supportTicketsTable.id, ticketId)).for("update");
      if (!existing) return null;
      const update: Partial<typeof supportTicketsTable.$inferInsert> = {};
      const statusChanged = status !== undefined && status !== existing.status;
      const priorityChanged = priority !== undefined && priority !== existing.priority;
      const now = new Date();
      if (statusChanged) {
        update.status = status;
        if (status === "resolved" || status === "closed") {
          update.resolvedBy = req.user!.userId;
          update.resolvedAt = now;
        } else {
          update.resolvedBy = null;
          update.resolvedAt = null;
          update.resolutionNote = null;
        }
      }
      if ((status === "resolved" || status === "closed") && resolutionNote && resolutionNote !== existing.resolutionNote) update.resolutionNote = resolutionNote;
      if (priorityChanged) update.priority = priority;
      if (adminNotes !== undefined && (adminNotes || null) !== existing.adminNotes) update.adminNotes = adminNotes || null;
      const fields = Object.keys(update);
      if (!fields.length) return existing;

      const [changed] = await tx.update(supportTicketsTable).set({ ...update, updatedAt: now })
        .where(eq(supportTicketsTable.id, ticketId)).returning();
      await persistAdminAction(tx, req, "support_ticket_updated", "support_ticket", ticketId, {
        fields, ...(statusChanged ? { status } : {}), ...(priorityChanged ? { priority } : {}),
      });
      if (statusChanged || priorityChanged) {
        await queueSupportNotice(tx, { id: generateId(), ticketId, kind: statusChanged ? "status" : "priority", status: changed.status, priority: changed.priority });
      }
      return changed;
    });
    if (!ticket) return res.status(404).json({ error: "Support ticket not found" });
    return res.json({ ticket });
  } catch (e) {
    if (supportMutationBusy(e, res)) return;
    logger.error({ err: e }, "admin support status error");
    return res.status(500).json({ error: "Failed to update ticket status" });
  }
});

// ─── Ticket Notes ──────────────────────────────────────────────────────────

// Complaint assignee directory. Only admins who can actually work complaint
// mutations are returned; this avoids assigning tickets to read-only operators.
router.get("/support/assignees", requirePermission("complaints.write"), async (_req, res) => {
  try {
    const admins = await db
      .select({ id: usersTable.id, name: usersTable.name, role: usersTable.role, adminRole: usersTable.adminRole, adminPermissions: usersTable.adminPermissions })
      .from(usersTable)
      .where(and(
        eq(usersTable.role, "admin"),
        eq(usersTable.isDeactivated, false),
        eq(usersTable.isBlocked, false),
        eq(usersTable.accountStatus, "active"),
      ))
      .orderBy(usersTable.name);

    const assignees = admins
      .filter((admin) => hasAdminPermission(admin as any, "complaints.write"))
      .map((admin) => ({
        id: admin.id,
        name: admin.name,
        adminRole: admin.adminRole,
      }));

    return res.json({ assignees });
  } catch (e) {
    logger.error({ err: e }, "support assignee directory error");
    return res.status(500).json({ error: "Failed to load complaint assignees" });
  }
});

router.get("/support/:id/notes", requirePermission("complaints.read"), async (req, res) => {
  try {
    const ticket = await db.query.supportTicketsTable.findFirst({ where: eq(supportTicketsTable.id, String(req.params.id)) });
    if (!ticket) return res.status(404).json({ error: "Support ticket not found" });
    const notes = await db
      .select()
      .from(ticketNotesTable)
      .where(eq(ticketNotesTable.ticketId, String(req.params.id)))
      .orderBy(desc(ticketNotesTable.createdAt));
    return res.json({ notes });
  } catch (e) {
    return res.status(500).json({ error: "Failed to load ticket notes" });
  }
});

router.post("/support/:id/notes", requirePermission("complaints.write"), async (req: AuthRequest, res) => {
  const input = parseSupportNote(req.body);
  if (!input) return res.status(400).json({ error: "Enter a note of 2–4,000 characters and a valid visibility choice." });
  try {
    const ticketId = String(req.params.id);
    const adminId = req.user!.userId;
    const { note, isInternal, clientRequestId } = input;
    const result = await db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
      const [ticket] = await tx.select({ id: supportTicketsTable.id }).from(supportTicketsTable).where(eq(supportTicketsTable.id, ticketId)).for("update");
      if (!ticket) return { status: 404, body: { error: "Support ticket not found" } } as const;
      const admin = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, adminId), columns: { name: true } });
      const newNote = { id: supportRequestIdentity("support-note:" + ticketId, adminId, clientRequestId),
        ticketId, adminId, adminName: admin?.name || "Admin", note, isInternal };
      const [created] = await tx.insert(ticketNotesTable).values(newNote).onConflictDoNothing({ target: ticketNotesTable.id }).returning();
      if (!created) {
        const existing = await tx.query.ticketNotesTable.findFirst({ where: and(eq(ticketNotesTable.id, newNote.id), eq(ticketNotesTable.ticketId, ticketId), eq(ticketNotesTable.adminId, adminId)) });
        if (!existing || existing.note !== note || existing.isInternal !== isInternal) return { status: 409, body: { error: "A note was already submitted with different details. Refresh the thread.", code: "IDEMPOTENCY_CONFLICT" } } as const;
        return { status: 200, body: { note: existing, duplicate: true } } as const;
      }
      await persistAdminAction(tx, req, "ticket_note_added", "support_ticket", ticketId, { noteId: created.id, isInternal });
      if (!isInternal) await queueSupportNotice(tx, { id: generateId(), ticketId, kind: "reply", noteId: created.id });
      return { status: 201, body: { note: created } } as const;
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (supportMutationBusy(e, res)) return;
    logger.error({ err: e }, "support note create error");
    return res.status(500).json({ error: "Failed to add ticket note" });
  }
});

router.patch("/support/:id/assign", requirePermission("complaints.write"), async (req: AuthRequest, res) => {
  const input = parseSupportAssignee(req.body);
  if (!input) return res.status(400).json({ error: "Select a valid administrator or explicitly unassign the ticket." });
  try {
    const ticketId = String(req.params.id);
    const targetAdminId = input.assignedTo;
    const result = await db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
      const [ticket] = await tx.select().from(supportTicketsTable).where(eq(supportTicketsTable.id, ticketId)).for("update");
      if (!ticket) return { status: 404, body: { error: "Support ticket not found" } } as const;
      let targetAdminName: string | null = null;
      if (targetAdminId) {
        const [target] = await tx.select({ id: usersTable.id, name: usersTable.name, role: usersTable.role, adminRole: usersTable.adminRole, adminPermissions: usersTable.adminPermissions })
          .from(usersTable).where(and(eq(usersTable.id, targetAdminId), eq(usersTable.role, "admin"), eq(usersTable.isDeactivated, false), eq(usersTable.isBlocked, false), eq(usersTable.accountStatus, "active"))).for("share");
        if (!target) return { status: 400, body: { error: "Assigned administrator is not active" } } as const;
        if (!hasAdminPermission(target as any, "complaints.write")) return { status: 400, body: { error: "Assigned administrator does not have complaint write access" } } as const;
        targetAdminName = target.name;
      }
      if (ticket.assignedTo === targetAdminId) return { status: 200, body: { ticket: { ...ticket, assignedToName: targetAdminName } } } as const;
      const [updated] = await tx.update(supportTicketsTable).set({ assignedTo: targetAdminId, updatedAt: new Date() })
        .where(eq(supportTicketsTable.id, ticketId)).returning();
      await persistAdminAction(tx, req, "support_ticket_assigned", "support_ticket", ticketId, { assignedTo: targetAdminId });
      return { status: 200, body: { ticket: { ...updated, assignedToName: targetAdminName } } } as const;
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (supportMutationBusy(e, res)) return;
    logger.error({ err: e }, "support ticket assignment error");
    return res.status(500).json({ error: "Failed to assign ticket" });
  }
});

// ─── Chat moderation ───────────────────────────────────────────────────────
router.get("/chats", requirePermission("complaints.read"), async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const locked = String(req.query.locked || "all");
    const conditions: any[] = [];
    if (q) {
      const like = `%${q}%`;
      conditions.push(or(
        ilike(chatsTable.participant1Name, like),
        ilike(chatsTable.participant2Name, like),
        ilike(chatsTable.service ?? sql`''`, like),
        eq(chatsTable.bookingId, q),
        eq(chatsTable.id, q),
      ));
    }
    if (locked === "true") conditions.push(eq(chatsTable.isLocked, true));
    if (locked === "false") conditions.push(eq(chatsTable.isLocked, false));
    const chats = await db.select().from(chatsTable)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(chatsTable.lastMessageAt))
      .limit(200);
    return res.json({ chats });
  } catch (error) {
    logger.error({ err: error }, "admin chats list error");
    return res.status(500).json({ error: "Failed to load conversations" });
  }
});

router.get("/chats/:id/messages", requirePermission("complaints.read"), async (req, res) => {
  try {
    const chat = await db.query.chatsTable.findFirst({ where: eq(chatsTable.id, String(req.params.id)) });
    if (!chat) return res.status(404).json({ error: "Conversation not found" });
    const messages = await db.select().from(messagesTable)
      .where(eq(messagesTable.chatId, chat.id))
      .orderBy(messagesTable.createdAt)
      .limit(500);
    return res.json({ chat, messages });
  } catch (error) {
    logger.error({ err: error }, "admin chat messages error");
    return res.status(500).json({ error: "Failed to load conversation" });
  }
});

router.patch("/chats/:id/lock", requirePermission("complaints.write"), async (req: AuthRequest, res) => {
  try {
    const chatId = String(req.params.id);
    const isLocked = Boolean(req.body?.isLocked);
    const reason = String(req.body?.reason || "").trim();
    if (isLocked && reason.length < 3) return res.status(400).json({ error: "A lock reason is required" });
    const existing = await db.query.chatsTable.findFirst({ where: eq(chatsTable.id, chatId) });
    if (!existing) return res.status(404).json({ error: "Conversation not found" });
    await db.update(chatsTable).set({
      isLocked,
      lockedReason: isLocked ? reason.slice(0, 500) : null,
      lockedBy: isLocked ? req.user!.userId : null,
      lockedAt: isLocked ? new Date() : null,
      updatedAt: new Date(),
    }).where(eq(chatsTable.id, chatId));
    await logAdminAction(req, isLocked ? "chat_locked" : "chat_unlocked", "chat", chatId, {
      bookingId: existing.bookingId,
      reason: isLocked ? reason.slice(0, 500) : null,
    });
    return res.json({ success: true });
  } catch (error) {
    logger.error({ err: error }, "admin chat lock error");
    return res.status(500).json({ error: "Failed to update conversation" });
  }
});


// ─── Negotiation Operations ───────────────────────────────────────────────
router.get("/negotiations", requirePermission("operations.read"), async (req: AuthRequest, res) => {
  try {
    const status = String(req.query.status || "all");
    const q = String(req.query.q || "").trim();
    const conditions = [];
    if (status === "overdue") conditions.push(overdueNegotiation(new Date()));
    else if (status !== "all") conditions.push(eq(negotiationsTable.status, status));
    if (q) {
      const like = `%${q}%`;
      conditions.push(or(
        ilike(negotiationsTable.customerName, like),
        ilike(negotiationsTable.providerName, like),
        ilike(negotiationsTable.service, like),
        eq(negotiationsTable.id, q),
      ));
    }
    const rows = await db.select().from(negotiationsTable)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(negotiationsTable.createdAt))
      .limit(250);
    return res.json({ negotiations: rows });
  } catch (error) {
    logger.error({ err: error }, "admin negotiations list error");
    return res.status(500).json({ error: "Failed to load negotiations" });
  }
});

router.patch("/negotiations/:id/close", requirePermission("operations.write"), async (req: AuthRequest, res) => {
  try {
    const id = String(req.params.id);
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 5) return res.status(400).json({ error: "A reason of at least 5 characters is required" });
    const existing = await db.query.negotiationsTable.findFirst({ where: eq(negotiationsTable.id, id) });
    if (!existing) return res.status(404).json({ error: "Negotiation not found" });
    const messages = Array.isArray(existing.messages) ? [...existing.messages] : [];
    messages.push({
      id: generateId(),
      senderId: req.user!.userId,
      senderName: "Athoo Operations",
      text: `Negotiation closed by Athoo: ${reason.slice(0, 300)}`,
      timestamp: new Date().toISOString(),
    });
    const [updated] = await db.update(negotiationsTable).set({
      status: "rejected",
      messages,
      updatedAt: new Date(),
    }).where(and(
      eq(negotiationsTable.id, id),
      inArray(negotiationsTable.status, ["customer_offer", "provider_counter"]),
    )).returning();
    if (!updated) return res.status(409).json({ error: "Negotiation is already closed" });
    await logAdminAction(req, "negotiation_closed", "negotiation", id, { reason: reason.slice(0, 500) });
    emitToUser(updated.customerId, "negotiation:rejected", { negotiation: updated });
    emitToUser(updated.providerId, "negotiation:rejected", { negotiation: updated });
    await Promise.all([
      notifyUser({ userId: updated.customerId, title: "Negotiation closed", body: reason, type: "negotiation", link: `/negotiations/${id}`, data: { negotiationId: id } }),
      notifyUser({ userId: updated.providerId, title: "Negotiation closed", body: reason, type: "negotiation", link: `/negotiations/${id}`, data: { negotiationId: id } }),
    ]).catch(() => undefined);
    return res.json({ negotiation: updated });
  } catch (error) {
    logger.error({ err: error }, "admin negotiation close error");
    return res.status(500).json({ error: "Failed to close negotiation" });
  }
});

// ─── Audit Log ─────────────────────────────────────────────────────────────

async function logAdminAction(req: AuthRequest, action: string, target?: string, targetId?: string, details?: Record<string, unknown>) {
  try { await persistAdminAction(db, req, action, target, targetId, details); }
  catch { /* Existing non-financial audit policy retained. */ }
}
function financeMutationConflict(error: unknown, res: Response): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.cause?.code || e?.code;
  if (error instanceof FinanceLedgerConflictError) {
    res.status(409).json({ error: error.message, code: "LEDGER_RECONCILIATION_REQUIRED" });
    return true;
  }
  if (code === "55P03" || code === "40P01") {
    res.status(503).set("Retry-After", "2").json({ error: "Financial record is busy. Please retry with the same reference.", code: "FINANCE_BUSY" });
    return true;
  }
  return false;
}

router.get("/audit-log", requirePermission("audit.read"), async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(Math.max(1, Number(req.query.limit) || 100), 500);
    const explicitOffset = Number(req.query.offset);
    const offset = Number.isFinite(explicitOffset) && explicitOffset >= 0
      ? explicitOffset
      : (page - 1) * limit;
    const search = String(req.query.search || "").trim();
    const action = String(req.query.action || "").trim();

    const conditions = [];
    if (search) {
      const like = `%${search}%`;
      conditions.push(or(
        ilike(auditLogTable.adminName, like),
        ilike(auditLogTable.adminRole, like),
        ilike(auditLogTable.action, like),
        ilike(auditLogTable.target, like),
        ilike(auditLogTable.targetId, like),
      ));
    }
    if (action) {
      conditions.push(ilike(auditLogTable.action, `%${action}%`));
    }

    const whereClause =
      conditions.length === 0
        ? undefined
        : conditions.length === 1
          ? conditions[0]
          : and(...conditions);

    let logsQuery = db.select().from(auditLogTable).$dynamic();
    if (whereClause) logsQuery = logsQuery.where(whereClause);

    const [rows, total] = await Promise.all([
      logsQuery
        .orderBy(desc(auditLogTable.createdAt))
        .limit(limit)
        .offset(offset),
      whereClause ? db.$count(auditLogTable, whereClause) : db.$count(auditLogTable),
    ]);

    const logs = rows.map((row) => {
      // A malformed entry with a URL in the primary key and action is retained
      // as incident evidence, but its payload is never sent to the admin UI.
      if (/^https?:\/\//i.test(row.id) && /^https?:\/\//i.test(row.action)) {
        return {
          id: createHash("sha256").update(row.id).digest("hex"),
          adminName: "Unavailable",
          action: "audit_entry_quarantined",
          targetType: null,
          ipAddress: null,
          createdAt: row.createdAt,
        };
      }
      return { ...row, targetType: row.target, ipAddress: row.ip };
    });

    return res.json({ logs, entries: logs, total: Number(total), page, limit, offset });
  } catch (e) {
    logger.error({ err: e }, "audit log fetch error");
    return res.status(500).json({ error: "Failed to load audit log" });
  }
});

// ─── Login History ─────────────────────────────────────────────────────────

router.get("/login-history", requirePermission("audit.read"), async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = (page - 1) * limit;
    const successParam = req.query.success;

    let query = db.select().from(loginHistoryTable).$dynamic();
    if (successParam === "true") query = query.where(eq(loginHistoryTable.success, true));
    else if (successParam === "false") query = query.where(eq(loginHistoryTable.success, false));

    const [logs, totalResult] = await Promise.all([
      query.orderBy(desc(loginHistoryTable.createdAt)).limit(limit).offset(offset),
      db.$count(loginHistoryTable),
    ]);
    return res.json({ logs, total: totalResult, page, limit });
  } catch (e) {
    return res.status(500).json({ error: "Failed to load login history" });
  }
});

// ─── Internal Notifications ─────────────────────────────────────────────────

router.get("/notifications", requirePermission("notifications.read"), async (req: AuthRequest, res) => {
  try {
    const adminId = req.user!.userId;
    const notifications = await db
      .select()
      .from(adminNotificationsTable)
      .where(adminNotificationVisibility(req.user!))
      .orderBy(desc(adminNotificationsTable.createdAt))
      .limit(50);

    const withRead = notifications.map((n) => ({
      id: n.id, title: n.title, message: n.message, type: n.type, link: n.link, createdAt: n.createdAt,
      isRead: Array.isArray(n.readByAdminIds) ? n.readByAdminIds.includes(adminId) : false,
    }));

    const unreadResult = await db.execute<{ unread_count: number }>(sql`
      SELECT count(*)::int AS unread_count
      FROM admin_notifications
      WHERE ${adminNotificationVisibility(req.user!)}
        AND NOT (COALESCE(read_by_admin_ids, '[]'::jsonb) @> jsonb_build_array(${adminId}::text))
    `);
    const unreadCount = Number(unreadResult.rows[0]?.unread_count || 0);
    return res.json({ notifications: withRead, unreadCount });
  } catch (e) {
    return res.status(500).json({ error: "Failed to load notifications" });
  }
});

router.post("/notifications", requirePermission("notifications.write"), async (req: AuthRequest, res) => {
  try {
    const { title, message, type, link, targetAdminId } = req.body as {
      title?: string; message?: string; type?: string; link?: string; targetAdminId?: string;
    };
    if (!title?.trim() || !message?.trim()) return res.status(400).json({ error: "Title and message required" });

    const notif = await createAdminNotification({
      title,
      message,
      type: type || "info",
      link: link || null,
      targetAdminId: targetAdminId || null,
    });
    return res.json({ notification: notif });
  } catch (e) {
    return res.status(500).json({ error: "Failed to create notification" });
  }
});

router.patch("/notifications/:id/read", requirePermission("notifications.read"), async (req: AuthRequest, res) => {
  try {
    const adminId = req.user!.userId;
    const result = await db.execute<{ id: string }>(sql`
      UPDATE admin_notifications
      SET read_by_admin_ids = COALESCE(read_by_admin_ids, '[]'::jsonb) || jsonb_build_array(${adminId}::text)
      WHERE id = ${req.params.id as string}
        AND ${adminNotificationVisibility(req.user!)}
        AND NOT (COALESCE(read_by_admin_ids, '[]'::jsonb) @> jsonb_build_array(${adminId}::text))
      RETURNING id
    `);
    if (result.rows.length === 0) {
      const visible = await db.query.adminNotificationsTable.findFirst({
        where: and(
          eq(adminNotificationsTable.id, req.params.id as string),
          adminNotificationVisibility(req.user!),
        ),
      });
      if (!visible) return res.status(404).json({ error: "Notification not found" });
    }
    return res.json({ success: true });
  } catch (e) {
    return res.status(500).json({ error: "Failed to mark notification read" });
  }
});

router.patch("/notifications/read-all", requirePermission("notifications.read"), async (req: AuthRequest, res) => {
  try {
    const adminId = req.user!.userId;
    // Single SQL UPDATE that appends adminId to readByAdminIds for any row
    // (a) targeted to this admin or broadcast (NULL), and (b) where adminId
    // isn't already in the array. Avoids the previous N-update loop.
    await db.execute(sql`
      UPDATE admin_notifications
      SET read_by_admin_ids = COALESCE(read_by_admin_ids, '[]'::jsonb) || jsonb_build_array(${adminId}::text)
      WHERE ${adminNotificationVisibility(req.user!)}
        AND NOT (COALESCE(read_by_admin_ids, '[]'::jsonb) @> jsonb_build_array(${adminId}::text))
    `);
    return res.json({ success: true });
  } catch (e) {
    return res.status(500).json({ error: "Failed to mark all read" });
  }
});

// ─── Admin User Management ──────────────────────────────────────────────────

router.get("/admin-users", requireSuperAdmin, async (_req, res) => {
  try {
    const admins = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.role, "admin"))
      .orderBy(desc(usersTable.joinedAt));
    return res.json({ admins: admins.map((a) => safeUserAllowlist(a)), supportedRoles: ADMIN_ROLES });
  } catch (e) {
    return res.status(500).json({ error: "Failed to load admin users" });
  }
});

router.post("/admin-users", requireSuperAdmin, async (req: AuthRequest, res) => {
  try {
    const { name, phone, email, password, adminRole, adminPermissions } = req.body as Record<string, any>;
    if (!name?.trim() || !phone?.trim() || !password?.trim()) {
      return res.status(400).json({ error: "Name, phone, and password are required" });
    }
    if (!ADMIN_ROLES.includes(adminRole)) {
      return res.status(400).json({ error: "A valid admin role is required" });
    }
    const validatedPermissions = adminPermissions === undefined ? [] : validateAdminPermissions(adminPermissions);
    if (validatedPermissions === null) return res.status(400).json({ error: "Invalid admin permissions" });
    if (!isStrongAdminPassword(password)) return res.status(400).json({ error: "Admin password must be at least 12 characters and include upper, lower, number, and symbol" });

    const existing = await db.query.usersTable.findFirst({ where: eq(usersTable.phone, phone.trim()) });
    if (existing) return res.status(409).json({ error: "Phone already registered" });

    const bcrypt = await import("bcryptjs");
    const hashed = await bcrypt.hash(password, 12);

    const newAdminId = generateId();
    const newAdmin = {
      id: newAdminId,
      publicId: publicUserId("admin", newAdminId),
      name: name.trim(),
      phone: phone.trim(),
      email: email?.trim() || null,
      role: "admin" as const,
      password: hashed,
      adminRole: adminRole || null,
      adminPermissions: validatedPermissions,
      isVerified: true,
      isAvailable: true,
    };

    await db.insert(usersTable).values(newAdmin);
    await logAdminAction(req, "admin_user_created", "admin_user", newAdmin.id, { name: newAdmin.name, adminRole: newAdmin.adminRole });
    return res.json({ admin: safeUserAllowlist(newAdmin as any) });
  } catch (e) {
    return res.status(500).json({ error: "Failed to create admin user" });
  }
});

router.patch("/admin-users/:id", requireSuperAdmin, async (req: AuthRequest, res) => {
  try {
    const { name, email, adminRole, adminPermissions, password } = req.body as Record<string, any>;
    const existingAdmin = await db.query.usersTable.findFirst({ where: and(eq(usersTable.id, String(req.params.id)), eq(usersTable.role, "admin")) });
    if (!existingAdmin) return res.status(404).json({ error: "Admin not found" });
    if (adminRole !== undefined && !ADMIN_ROLES.includes(adminRole)) {
      return res.status(400).json({ error: "Invalid admin role" });
    }
    const validatedPermissions = adminPermissions === undefined ? undefined : validateAdminPermissions(adminPermissions);
    if (validatedPermissions === null) return res.status(400).json({ error: "Invalid admin permissions" });
    if (req.params.id === req.user!.userId && (adminRole !== undefined || adminPermissions !== undefined)) {
      return res.status(400).json({ error: "Use another super admin to change your own role or permissions" });
    }
    if (password?.trim() && !isStrongAdminPassword(password)) {
      return res.status(400).json({ error: "Admin password must be at least 12 characters and include upper, lower, number, and symbol" });
    }
    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (name?.trim()) updateData.name = name.trim();
    if (email !== undefined) updateData.email = email?.trim() || null;
    if (adminRole !== undefined) updateData.adminRole = adminRole;
    if (validatedPermissions !== undefined) updateData.adminPermissions = validatedPermissions;
    if (password?.trim()) {
      const bcrypt = await import("bcryptjs");
      updateData.password = await bcrypt.hash(password, 12);
    }

    const changed = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('admin-role-governance', 0))`);
      const actor = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
      if (!actor || actor.role !== "admin" || actor.adminRole !== "super_admin" || actor.isDeactivated || actor.isBlocked) return false;
      const target = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, String(req.params.id)) });
      if (!target || target.role !== "admin") return false;
      if (target.adminRole === "super_admin" && !target.isDeactivated && !target.isBlocked && adminRole && adminRole !== "super_admin") {
        const count = await tx.$count(usersTable, and(eq(usersTable.role, "admin"), eq(usersTable.adminRole, "super_admin"), eq(usersTable.isDeactivated, false), eq(usersTable.isBlocked, false)));
        if (Number(count) <= 1) return false;
      }
      await tx.update(usersTable).set(updateData).where(and(eq(usersTable.id, String(req.params.id)), eq(usersTable.role, "admin")));
      return true;
    });
    if (!changed) return res.status(409).json({ error: "The last super admin cannot be demoted or admin permissions have changed" });
    const updated = await db.query.usersTable.findFirst({ where: eq(usersTable.id, String(req.params.id)) });
    if (!updated || updated.role !== "admin") return res.status(404).json({ error: "Admin not found" });

    if (password?.trim() || adminRole !== undefined || adminPermissions !== undefined) {
      await revokeAllUserSessions(req.params.id, "admin_security_profile_changed");
    }
    await logAdminAction(req, "admin_user_updated", "admin_user", req.params.id, { adminRole: updateData.adminRole, permissionsChanged: adminPermissions !== undefined, passwordChanged: Boolean(password?.trim()) });
    return res.json({ admin: safeUserAllowlist(updated) });
  } catch (e) {
    return res.status(500).json({ error: "Failed to update admin user" });
  }
});

router.delete("/admin-users/:id", requireSuperAdmin, async (req: AuthRequest, res) => {
  try {
    if (req.params.id === req.user!.userId) return res.status(400).json({ error: "Cannot deactivate your own admin account" });
    const admin = await db.query.usersTable.findFirst({ where: and(eq(usersTable.id, String(req.params.id)), eq(usersTable.role, "admin")) });
    if (!admin) return res.status(404).json({ error: "Admin not found" });
    const changed = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('admin-role-governance', 0))`);
      const actor = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
      if (!actor || actor.role !== "admin" || actor.adminRole !== "super_admin" || actor.isDeactivated || actor.isBlocked) return false;
      const target = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, String(req.params.id)) });
      if (!target || target.role !== "admin") return false;
      if (target.adminRole === "super_admin" && !target.isDeactivated && !target.isBlocked) {
        const count = await tx.$count(usersTable, and(eq(usersTable.role, "admin"), eq(usersTable.adminRole, "super_admin"), eq(usersTable.isDeactivated, false), eq(usersTable.isBlocked, false)));
        if (Number(count) <= 1) return false;
      }
      await tx.update(usersTable).set({ isDeactivated: true, accountStatus: "deactivated", updatedAt: new Date() }).where(eq(usersTable.id, target.id));
      return true;
    });
    if (!changed) return res.status(409).json({ error: "The last active super admin cannot be deactivated or admin permissions have changed" });
    await revokeAllUserSessions(req.params.id, "admin_account_deactivated");
    await logAdminAction(req, "admin_user_deactivated", "admin_user", req.params.id, { name: admin.name });
    return res.json({ success: true });
  } catch (e) {
    return res.status(500).json({ error: "Failed to deactivate admin user" });
  }
});

router.post("/admin-users/:id/reactivate", requireSuperAdmin, async (req: AuthRequest, res) => {
  const admin = await db.query.usersTable.findFirst({ where: and(eq(usersTable.id, String(req.params.id)), eq(usersTable.role, "admin")) });
  if (!admin) return res.status(404).json({ error: "Admin not found" });
  await db.update(usersTable).set({ isDeactivated: false, accountStatus: "active", adminFailedLoginCount: 0, adminLockedUntil: null, updatedAt: new Date() }).where(eq(usersTable.id, String(req.params.id)));
  await logAdminAction(req, "admin_user_reactivated", "admin_user", req.params.id, { name: admin.name });
  return res.json({ success: true });
});

// ─── Finance overview ───────────────────────────────────────────────────────
router.get("/finance/summary", requirePermission("finance.read"), async (_req, res) => {
  try {
    const settings = await getPlatformSettings();
    const [
      providerDues,
      [dueTotals],
      completedTotals,
      ledgerTotals,
      pendingCommissionProofs,
      pendingWithdrawals,
      approvedWithdrawals,
      pendingRefunds,
      approvedRefunds,
      recentLedger,
    ] = await Promise.all([
      db.select({
        id: usersTable.id, name: usersTable.name, phone: usersTable.phone,
        pendingCommission: usersTable.pendingCommission, totalCommission: usersTable.totalCommission,
        commissionLimit: usersTable.commissionLimit, isBlocked: usersTable.isBlocked,
      }).from(usersTable)
        .where(pendingProviderDues)
        .orderBy(desc(usersTable.pendingCommission)).limit(500),
      db.select({
        pendingCommissionDues: sql<number>`coalesce(sum(${usersTable.pendingCommission}), 0)`,
        blockedProviders: sql<number>`count(*) filter (where ${usersTable.isBlocked} = true)::int`,
      }).from(usersTable).where(pendingProviderDues),
      db.select({
        completedJobValue: sql<number>`coalesce(sum(${completedJobValue}),0)::float8`,
        commissionEarned: sql<number>`coalesce(sum(${bookingsTable.commissionAmount}),0)::float8`,
        providerEarnings: sql<number>`coalesce(sum(${bookingsTable.providerAmount}),0)::float8`,
        completedBookings: sql<number>`count(*)::int`,
      }).from(bookingsTable).where(eq(bookingsTable.status, "completed")),
      db.select({ entryType: financeLedgerTable.entryType, amount: sql<number>`coalesce(sum(${financeLedgerTable.amount}),0)::float8` })
        .from(financeLedgerTable).groupBy(financeLedgerTable.entryType),
      db.$count(commissionPaymentsTable, eq(commissionPaymentsTable.status, "pending")),
      db.$count(withdrawalRequestsTable, eq(withdrawalRequestsTable.status, "pending")),
      db.$count(withdrawalRequestsTable, eq(withdrawalRequestsTable.status, "approved")),
      db.$count(refundRequestsTable, eq(refundRequestsTable.status, "pending")),
      db.$count(refundRequestsTable, eq(refundRequestsTable.status, "approved")),
      db.select().from(financeLedgerTable).orderBy(desc(financeLedgerTable.occurredAt)).limit(200),
    ]);
    const ledger = Object.fromEntries(ledgerTotals.map((row) => [row.entryType, Number(row.amount || 0)]));
    const totals = completedTotals[0] || { completedJobValue: 0, commissionEarned: 0, providerEarnings: 0, completedBookings: 0 };
    return res.json({
      settings,
      providerDues,
      totals: {
        ...totals,
        commissionReceived: Number(ledger.commission_received || 0),
        withdrawalsPaid: Number(ledger.provider_withdrawal || 0),
        refundsPaid: Number(ledger.customer_refund || 0),
        promoReimbursementsPaid: Number(ledger.customer_promo_reimbursement || 0),
        subscriptionRevenue: Number(ledger.subscription_received || 0),
        pendingCommissionDues: Number(dueTotals?.pendingCommissionDues ?? 0),
        blockedProviders: Number(dueTotals?.blockedProviders ?? 0),
      },
      queues: {
        pendingCommissionProofs: Number(pendingCommissionProofs),
        pendingWithdrawals: Number(pendingWithdrawals),
        approvedWithdrawals: Number(approvedWithdrawals),
        pendingRefunds: Number(pendingRefunds),
        approvedRefunds: Number(approvedRefunds),
      },
      recentLedger,
    });
  } catch (error) {
    logger.error({ err: error }, "admin finance summary error");
    return res.status(500).json({ error: "Failed to load finance summary" });
  }
});

// ─── Reports ────────────────────────────────────────────────────────────────

router.get("/reports", requirePermission("reports.read"), async (req: AuthRequest, res) => {
  try {
    const canFinance = hasAdminPermission(req.user!, "finance.read");
    const canProviders = hasAdminPermission(req.user!, "users.read");
    const range = parseAdminReportRange(req.query.from, req.query.to);
    if (!range) return res.status(400).json({ error: "A valid report date range of up to five years is required" });
    const { from, to, granularity } = range;
    const bucketFormat = granularity === "month" ? sql.raw("'YYYY-MM'") : sql.raw("'YYYY-MM-DD'");
    // All aggregate queries use one bounded read-only transaction. The global
    // pool timeout remains a secondary safety bound and no raw rows leave it.
    const report = await db.transaction(async tx => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    await tx.execute(sql`SET LOCAL statement_timeout = '5000ms'`);
    const completionTs = sql`coalesce(${bookingsTable.jobCompletedAt}, ${bookingsTable.updatedAt})`;

    const revenueTrend = () => tx.select({
      day: sql<string>`to_char(${completionTs}, ${bucketFormat})`,
      completedBookings: sql<number>`count(*)::int`,
      jobValue: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${completedJobValue}),0)::float8 ELSE 0 END`,
      commission: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${bookingsTable.commissionAmount}),0)::float8 ELSE 0 END`,
      providerEarnings: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${bookingsTable.providerAmount}),0)::float8 ELSE 0 END`,
      }).from(bookingsTable)
      .where(and(eq(bookingsTable.status, "completed"), gte(completionTs, from), lte(completionTs, to)))
      .groupBy(sql`to_char(${completionTs}, ${bucketFormat})`)
      .orderBy(sql`to_char(${completionTs}, ${bucketFormat})`);

    if (req.query.view === "trend") {
      return { revenueByDay: await revenueTrend(), capabilities: { finance: canFinance, providers: canProviders } };
    }

    const [
      bookingsByStatus,
      bookingsByService,
      revenueByDay,
      newUsersByDay,
      topProviders,
      topServices,
      cashMovements,
      ledgerByDay,
    ] = await Promise.all([
      tx.select({ status: bookingsTable.status, count: sql<number>`count(*)::int` })
        .from(bookingsTable)
        .where(and(gte(bookingsTable.createdAt, from), lte(bookingsTable.createdAt, to)))
        .groupBy(bookingsTable.status),

      tx.select({
        service: bookingsTable.service,
        count: sql<number>`count(*)::int`,
        jobValue: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${completedJobValue}),0)::float8 ELSE 0 END`,
        commission: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${bookingsTable.commissionAmount}),0)::float8 ELSE 0 END`,
      }).from(bookingsTable)
        .where(and(eq(bookingsTable.status, "completed"), gte(completionTs, from), lte(completionTs, to)))
        .groupBy(bookingsTable.service)
        .orderBy(sql`count(*) desc`)
        .limit(10),

      revenueTrend(),

      tx.select({
        day: sql<string>`to_char(${usersTable.joinedAt}, ${bucketFormat})`,
        customers: sql<number>`count(*) filter (where ${usersTable.role} = 'customer')::int`,
        providers: sql<number>`count(*) filter (where ${usersTable.role} = 'provider')::int`,
      }).from(usersTable)
        .where(and(gte(usersTable.joinedAt, from), lte(usersTable.joinedAt, to)))
        .groupBy(sql`to_char(${usersTable.joinedAt}, ${bucketFormat})`)
        .orderBy(sql`to_char(${usersTable.joinedAt}, ${bucketFormat})`),

      canProviders ? tx.select({
        id: usersTable.id, name: usersTable.name, totalJobs: sql<number>`count(*)::int`,
        rating: usersTable.rating, ratingCount: usersTable.ratingCount,
        pendingCommission: sql<number>`CASE WHEN ${canFinance} THEN ${usersTable.pendingCommission} ELSE 0 END`, totalCommission: sql<number>`CASE WHEN ${canFinance} THEN coalesce(sum(${bookingsTable.commissionAmount}),0)::float8 ELSE 0 END`,
      }).from(bookingsTable).innerJoin(usersTable, eq(bookingsTable.providerId, usersTable.id))
        .where(and(eq(usersTable.role, "provider"), eq(bookingsTable.status, "completed"), gte(completionTs, from), lte(completionTs, to)))
        .groupBy(usersTable.id, usersTable.name, usersTable.rating, usersTable.ratingCount, usersTable.pendingCommission)
        .orderBy(sql`count(*) DESC`, usersTable.id).limit(10) : Promise.resolve([]),

      tx.select({ service: bookingsTable.service, count: sql<number>`count(*)::int` })
        .from(bookingsTable)
        .where(and(eq(bookingsTable.status, "completed"), gte(completionTs, from), lte(completionTs, to)))
        .groupBy(bookingsTable.service).orderBy(sql`count(*) desc`).limit(8),

      canFinance ? tx.select({ entryType: financeLedgerTable.entryType, amount: sql<number>`coalesce(sum(${financeLedgerTable.amount}),0)::float8`, count: sql<number>`count(*)::int` })
        .from(financeLedgerTable)
        .where(and(gte(financeLedgerTable.occurredAt, from), lte(financeLedgerTable.occurredAt, to)))
        .groupBy(financeLedgerTable.entryType) : Promise.resolve([]),

      canFinance ? tx.select({
        day: sql<string>`to_char(${financeLedgerTable.occurredAt}, ${bucketFormat})`,
        commissions: sql<number>`coalesce(sum(${financeLedgerTable.amount}) filter (where ${financeLedgerTable.entryType} = 'commission_received'),0)::float8`,
        withdrawals: sql<number>`coalesce(sum(${financeLedgerTable.amount}) filter (where ${financeLedgerTable.entryType} = 'provider_withdrawal'),0)::float8`,
        promoReimbursements: sql<number>`coalesce(sum(${financeLedgerTable.amount}) filter (where ${financeLedgerTable.entryType} = 'customer_promo_reimbursement'),0)::float8`,
        refunds: sql<number>`coalesce(sum(${financeLedgerTable.amount}) filter (where ${financeLedgerTable.entryType} = 'customer_refund'),0)::float8`,
        subscriptions: sql<number>`coalesce(sum(${financeLedgerTable.amount}) filter (where ${financeLedgerTable.entryType} = 'subscription_received'),0)::float8`,
      }).from(financeLedgerTable)
        .where(and(gte(financeLedgerTable.occurredAt, from), lte(financeLedgerTable.occurredAt, to)))
        .groupBy(sql`to_char(${financeLedgerTable.occurredAt}, ${bucketFormat})`)
        .orderBy(sql`to_char(${financeLedgerTable.occurredAt}, ${bucketFormat})`) : Promise.resolve([]),
    ]);

    return {
      bookingsByStatus, bookingsByService, revenueByDay, newUsersByDay, topProviders, topServices,
      cashMovements, ledgerByDay, granularity, capabilities: { finance: canFinance, providers: canProviders }, providerRankingScope: "period", period: { from: from.toISOString(), to: to.toISOString() },
    };
    });
    return res.json(report);
  } catch (e) {
    logger.error({ err: e }, "reports error");
    return res.status(500).json({ error: "Failed to generate reports" });
  }
});

// ─── CSV Export ─────────────────────────────────────────────────────────────

router.get("/export/:type", requirePermission("export.read"), async (req: AuthRequest, res) => {
  try {
    const type = String(req.params.type || "");
    const resourcePerm: Record<string, string> = { users: "users.read", providers: "users.read", bookings: "bookings.read", finance: "finance.read", support: "support.read" };
    if (resourcePerm[type] && !hasAdminPermission((req as AuthRequest).user!, resourcePerm[type])) return res.status(403).json({ error: "Export permission is required for this data" });
    const fromInput = String(req.query.from || "").trim();
    const toInput = String(req.query.to || "").trim();
    const from = fromInput ? new Date(`${fromInput}T00:00:00.000Z`) : new Date(Date.now() - 30 * 86400000);
    const to = toInput ? new Date(`${toInput}T23:59:59.999Z`) : new Date();
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to) return res.status(400).json({ error: "A valid date range is required" });
    if (to.getTime() - from.getTime() > 366 * 86400000) return res.status(400).json({ error: "Export date range cannot exceed 366 days" });

    const csvCell = (value: unknown) => {
      let text = String(value ?? "");
      if (/^[=+@-]/.test(text) || text.startsWith("\t") || text.startsWith("\r")) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const csvRow = (values: unknown[]) => values.map(csvCell).join(",");
    const maxRows = 10_000;
    let header: string[] = [];
    let rows: unknown[][] = [];

    if (type === "users") {
      const result = await db.select().from(usersTable).where(and(gte(usersTable.joinedAt, from), lte(usersTable.joinedAt, to))).orderBy(desc(usersTable.joinedAt)).limit(maxRows + 1);
      header = ["ID","Name","Phone","Email","Role","Verified","Blocked","Deactivated","TotalJobs","Rating","PendingCommission","TotalCommission","JoinedAt"];
      rows = result.map(r => [r.id,r.name,r.phone,r.email || "",r.role,r.isVerified,r.isBlocked,r.isDeactivated,r.totalJobs,(r.rating || 0) / 10,r.pendingCommission,r.totalCommission,r.joinedAt?.toISOString() || ""]);
    } else if (type === "bookings") {
      const result = await db.select().from(bookingsTable).where(and(gte(bookingsTable.createdAt, from), lte(bookingsTable.createdAt, to))).orderBy(desc(bookingsTable.createdAt)).limit(maxRows + 1);
      header = ["ID","CustomerName","CustomerPhone","ProviderName","ProviderPhone","Service","Status","PaymentStatus","Price","CommissionAmount","ProviderAmount","Address","ScheduledDate","ScheduledTime","Rating","CreatedAt"];
      rows = result.map(r => [r.id,r.customerName,r.customerPhone,r.providerName,r.providerPhone,r.service,r.status,r.paymentStatus,r.price || 0,r.commissionAmount || 0,r.providerAmount || 0,r.address,r.scheduledDate,r.scheduledTime,r.rating || "",r.createdAt?.toISOString() || ""]);
    } else if (type === "finance") {
      const result = await db.select().from(financeLedgerTable).where(and(gte(financeLedgerTable.occurredAt, from), lte(financeLedgerTable.occurredAt, to))).orderBy(desc(financeLedgerTable.occurredAt)).limit(maxRows + 1);
      header = ["ID","Type","ReferenceType","ReferenceID","BookingID","ProviderID","CustomerID","Amount","PaymentReference","Note","CreatedBy","OccurredAt"];
      rows = result.map(r => [r.id,r.entryType,r.referenceType,r.referenceId,r.bookingId || "",r.providerId || "",r.customerId || "",r.amount,r.paymentReference || "",r.note || "",r.createdBy || "",r.occurredAt?.toISOString() || ""]);
    } else if (type === "providers") {
      const result = await db.select().from(usersTable).where(and(eq(usersTable.role, "provider"), gte(usersTable.joinedAt, from), lte(usersTable.joinedAt, to))).orderBy(desc(usersTable.totalJobs)).limit(maxRows + 1);
      header = ["ID","Name","Phone","Email","Location","Services","Rating","RatingCount","TotalJobs","Verified","Available","Blocked","PendingCommission","TotalCommission","JoinedAt"];
      rows = result.map(r => [r.id,r.name,r.phone,r.email || "",r.location || "",(r.services || []).join("|"),(r.rating || 0) / 10,r.ratingCount,r.totalJobs,r.isVerified,r.isAvailable,r.isBlocked,r.pendingCommission,r.totalCommission,r.joinedAt?.toISOString() || ""]);
    } else if (type === "support") {
      const result = await db.select().from(supportTicketsTable).where(and(gte(supportTicketsTable.createdAt, from), lte(supportTicketsTable.createdAt, to))).orderBy(desc(supportTicketsTable.createdAt)).limit(maxRows + 1);
      header = ["ID","UserName","UserPhone","UserRole","Subject","Status","Priority","AssignedTo","ResolvedAt","CreatedAt"];
      rows = result.map(r => [r.id,r.userName,r.userPhone,r.userRole,r.subject,r.status,r.priority,r.assignedTo || "",r.resolvedAt?.toISOString() || "",r.createdAt?.toISOString() || ""]);
    } else {
      return res.status(400).json({ error: "Invalid export type. Use: users, bookings, finance, providers, support" });
    }
    if (rows.length > maxRows) return res.status(413).json({ error: `Export exceeds ${maxRows} rows. Choose a smaller date range.` });
    const csv = "\uFEFF" + csvRow(header) + "\n" + rows.map(csvRow).join("\n");
    await logAdminAction(req, "data_exported", "report", type, { from: from.toISOString(), to: to.toISOString(), rowCount: rows.length });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="athoo-${type}-${fromInput || 'recent'}-${toInput || 'today'}.csv"`);
    return res.send(csv);
  } catch (e) {
    logger.error({ err: e }, "export error");
    return res.status(500).json({ error: "Failed to generate export" });
  }
});

// ─── Promotions ─────────────────────────────────────────────────────────────

router.get("/promo-reimbursements", requirePermission("finance.read"), async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : "payable";
  if (!["awaiting_receipt", "payable", "settled"].includes(status)) {
    return res.status(400).json({ error: "Invalid reimbursement status" });
  }
  const page = Math.min(1000, Math.max(1, Math.floor(Number(req.query.page) || 1)));
  try {
    const rows = await db.select({
      bookingId: bookingPromoReimbursementsTable.bookingId,
      bookingPublicId: bookingsTable.publicId,
      providerName: usersTable.name,
      amount: bookingPromoReimbursementsTable.amount,
      status: bookingPromoReimbursementsTable.status,
      paymentReference: bookingPromoReimbursementsTable.paymentReference,
      settledAt: bookingPromoReimbursementsTable.settledAt,
    }).from(bookingPromoReimbursementsTable)
      .innerJoin(bookingsTable, eq(bookingsTable.id, bookingPromoReimbursementsTable.bookingId))
      .innerJoin(usersTable, eq(usersTable.id, bookingPromoReimbursementsTable.providerId))
      .where(eq(bookingPromoReimbursementsTable.status, status))
      .orderBy(desc(bookingPromoReimbursementsTable.createdAt), desc(bookingPromoReimbursementsTable.bookingId))
      .limit(51).offset((page - 1) * 50);
    return res.json({ reimbursements: rows.slice(0, 50), hasNext: rows.length > 50 });
  } catch (error) {
    logger.error({ err: error }, "promo reimbursement list failed");
    return res.status(500).json({ error: "Failed to load promo reimbursements" });
  }
});

router.post("/promo-reimbursements/:id/record", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  const reference = typeof req.body?.paymentReference === "string" ? req.body.paymentReference.trim() : "";
  if (!/^[a-z0-9][a-z0-9./_-]{2,119}$/i.test(reference)) {
    return res.status(400).json({ error: "Enter a valid reference for the completed transfer" });
  }
  const bookingId = req.params.id;
  try {
    const result = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5000ms'`);
      const [reimbursement] = await tx.select().from(bookingPromoReimbursementsTable)
        .where(eq(bookingPromoReimbursementsTable.bookingId, bookingId)).for("update");
      if (!reimbursement) return { status: 404 as const, error: "Reimbursement not found" };
      if (reimbursement.status === "settled" && reimbursement.paymentReference === reference) {
        const ledger = await tx.query.financeLedgerTable.findFirst({ where: and(
          eq(financeLedgerTable.referenceType, "booking_promo_reimbursement"), eq(financeLedgerTable.referenceId, bookingId),
        ) });
        if (!ledger || ledger.entryType !== "customer_promo_reimbursement" || ledger.amount !== reimbursement.amount ||
            ledger.paymentReference !== reference || ledger.bookingId !== bookingId || ledger.providerId !== reimbursement.providerId) {
          throw new FinanceLedgerConflictError();
        }
        return { status: 200 as const, duplicate: true };
      }
      if (reimbursement.status !== "payable") {
        return { status: 409 as const, error: "Reimbursement must be payable and unsettled" };
      }
      const now = new Date();
      await tx.update(bookingPromoReimbursementsTable).set({
        status: "settled", paymentReference: reference, settledBy: req.user!.userId, settledAt: now,
      }).where(eq(bookingPromoReimbursementsTable.bookingId, bookingId));
      await recordFinanceLedgerEntry(tx, {
        id: generateId(), entryType: "customer_promo_reimbursement", referenceType: "booking_promo_reimbursement",
        referenceId: bookingId, bookingId, providerId: reimbursement.providerId, amount: reimbursement.amount,
        paymentReference: reference, createdBy: req.user!.userId, occurredAt: now,
      });
      await persistAdminAction(tx, req, "promo_reimbursement_recorded", "booking_promo_reimbursement", bookingId, { amount: reimbursement.amount });
      return { status: 200 as const, duplicate: false };
    });
    if ("error" in result) return res.status(result.status).json({ error: result.error });
    return res.json({ success: true, duplicate: result.duplicate });
  } catch (error: any) {
    if (financeMutationConflict(error, res)) return;
    if ((error?.cause?.code || error?.code) === "23505") {
      return res.status(409).json({ error: "This transfer reference has already been recorded" });
    }
    logger.error({ err: error, bookingId }, "promo reimbursement recording failed");
    return res.status(500).json({ error: "Failed to record promo reimbursement" });
  }
});

router.get("/commission-incentives", requirePermission("finance.read"), async (_req, res) => {
  try {
    const rules = await db.select().from(providerCommissionIncentivesTable)
      .orderBy(desc(providerCommissionIncentivesTable.createdAt));
    return res.json({ rules });
  } catch (error) {
    logger.error({ err: error }, "commission incentives list failed");
    return res.status(500).json({ error: "Failed to load commission incentives" });
  }
});

router.get("/commission-incentives/providers", requirePermission("finance.write"), async (req, res) => {
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 80) : "";
  try {
    const providers = await db.select({ id: usersTable.id, publicId: usersTable.publicId, name: usersTable.name })
      .from(usersTable).where(and(
        eq(usersTable.role, "provider"), eq(usersTable.isDeactivated, false),
        search ? sql`(${usersTable.name} ilike ${`%${search}%`} OR ${usersTable.publicId} ilike ${`%${search}%`})` : undefined,
      )).orderBy(usersTable.name).limit(25);
    return res.json({ providers });
  } catch (error) {
    logger.error({ err: error }, "commission incentive provider search failed");
    return res.status(500).json({ error: "Failed to search providers" });
  }
});

async function saveCommissionIncentive(req: AuthRequest, res: Response) {
  const input = req.body || {};
  const ruleId = req.params.id || generateId();
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const { isActive, audience, discountPercent, completedJobsRequired, minimumJobValue, monthlyJobValueRequired } = input;
  const validNumber = (value: unknown, min: number, max: number) =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
  if (!name || name.length > 100 || typeof isActive !== "boolean" || !["all", "selected"].includes(audience) ||
      !validNumber(discountPercent, 1, 100) || !validNumber(completedJobsRequired, 0, 10_000) ||
      !validNumber(minimumJobValue, 0, 10_000_000) || !validNumber(monthlyJobValueRequired, 0, 100_000_000)) {
    return res.status(400).json({ error: "Enter a rule name, a 1–100% discount and valid qualifying amounts" });
  }
  const providerIds: string[] = [];
  if (audience === "selected") {
    if (!Array.isArray(input.providerIds) || !input.providerIds.length || input.providerIds.length > 250 ||
        !input.providerIds.every((id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 120)) {
      return res.status(400).json({ error: "Select between 1 and 250 provider accounts" });
    }
    providerIds.push(...new Set<string>(input.providerIds));
  }

  try {
    if (providerIds.length) {
      const selected = await db.select({ id: usersTable.id }).from(usersTable)
        .where(and(eq(usersTable.role, "provider"), inArray(usersTable.id, providerIds)));
      if (selected.length !== providerIds.length) return res.status(400).json({ error: "One or more selected accounts are not providers" });
    }
    const values = { name, isActive, audience, providerIds, discountPercent,
      completedJobsRequired, minimumJobValue, monthlyJobValueRequired, updatedAt: new Date() };
    const [rule] = req.params.id
      ? await db.update(providerCommissionIncentivesTable).set(values)
        .where(eq(providerCommissionIncentivesTable.id, ruleId)).returning()
      : await db.insert(providerCommissionIncentivesTable).values({ id: ruleId, ...values }).returning();
    if (!rule) return res.status(404).json({ error: "Commission incentive not found" });
    await logAdminAction(req, req.params.id ? "commission_incentive_updated" : "commission_incentive_created", "commission_incentive", ruleId, values);
    return res.status(req.params.id ? 200 : 201).json({ rule });
  } catch (error) {
    logger.error({ err: error, ruleId }, "commission incentive save failed");
    return res.status(500).json({ error: "Failed to save commission incentive" });
  }
}

router.post("/commission-incentives", requirePermission("finance.write"), saveCommissionIncentive);
router.patch("/commission-incentives/:id", requirePermission("finance.write"), saveCommissionIncentive);

function validPromoWholeAmount(value: unknown, minimum: number): boolean {
  if (value == null) return true;
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return false;
  const amount = Number(value);
  return Number.isInteger(amount) && amount >= minimum && amount <= 2_147_483_647;
}

router.get("/promotions", requirePermission("promotions.read"), async (req, res) => {
  try {
    const promos = await db.select().from(promotionsTable)
      .where(req.query.status === "active" ? activePromotion(new Date()) : undefined)
      .orderBy(desc(promotionsTable.createdAt));
    return res.json({ promotions: promos });
  } catch (e) {
    return res.status(500).json({ error: "Failed to load promotions" });
  }
});

router.post("/promotions", requirePermission("promotions.write"), async (req: AuthRequest, res) => {
  try {
    const { code, description, discountType, discountValue, maxUses, minBookingValue, maxDiscountAmount, isActive, validFrom, validUntil, audience = "both", oneUsePerUser = true } = req.body as Record<string, any>;
    if (typeof code !== "string" || !/^[A-Z0-9_-]{2,40}$/i.test(code.trim()) || discountValue == null || !validPromoWholeAmount(discountValue, 1)) {
      return res.status(400).json({ error: "Enter a valid promo code and a positive whole discount value" });
    }
    if (!["customer", "provider", "both"].includes(audience) || typeof oneUsePerUser !== "boolean" ||
        (maxUses != null && (!Number.isInteger(Number(maxUses)) || Number(maxUses) < 1 || Number(maxUses) > 10_000_000))) {
      return res.status(400).json({ error: "Enter a valid promo audience, per-account limit and maximum uses" });
    }

    if ((discountType && !["percentage", "fixed"].includes(discountType)) ||
        (discountType !== "fixed" && Number(discountValue) > 100) ||
        !validPromoWholeAmount(minBookingValue, 0) || !validPromoWholeAmount(maxDiscountAmount, 1)) {
      return res.status(400).json({ error: "Enter a valid discount, minimum bill and maximum discount" });
    }

    const existing = await db.query.promotionsTable.findFirst({ where: eq(promotionsTable.code, code.trim().toUpperCase()) });
    if (existing) return res.status(409).json({ error: "Promo code already exists" });

    const promo = {
      id: generateId(),
      code: code.trim().toUpperCase(),
      description: description?.trim() || null,
      discountType: discountType || "percentage",
      discountValue: Number(discountValue),
      maxUses: maxUses != null ? Number(maxUses) : null,
      audience,
      oneUsePerUser,
      minBookingValue: minBookingValue == null ? null : Number(minBookingValue),
      maxDiscountAmount: maxDiscountAmount == null ? null : Number(maxDiscountAmount),
      isActive: isActive !== false,
      validFrom: validFrom ? new Date(validFrom) : null,
      validUntil: validUntil ? new Date(validUntil) : null,
      createdBy: req.user!.userId,
    };
    await db.insert(promotionsTable).values(promo);
    await logAdminAction(req, "promotion_created", "promotion", promo.id, { code: promo.code });
    return res.json({ promotion: promo });
  } catch (e) {
    return res.status(500).json({ error: "Failed to create promotion" });
  }
});

router.patch("/promotions/:id", requirePermission("promotions.write"), async (req: AuthRequest, res) => {
  try {
    const { description, discountValue, maxUses, minBookingValue, maxDiscountAmount, isActive, validFrom, validUntil, audience, oneUsePerUser } = req.body as Record<string, any>;
    const existing = await db.query.promotionsTable.findFirst({ where: eq(promotionsTable.id, req.params.id) });
    if (!existing) return res.status(404).json({ error: "Promotion not found" });
    if ((discountValue !== undefined && (!validPromoWholeAmount(discountValue, 1) || discountValue == null ||
        (existing.discountType === "percentage" && Number(discountValue) > 100))) ||
        !validPromoWholeAmount(minBookingValue, 0) || !validPromoWholeAmount(maxDiscountAmount, 1)) {
      return res.status(400).json({ error: "Enter a valid discount, minimum bill and maximum discount" });
    }
    const update: Record<string, any> = { updatedAt: new Date() };
    if (description !== undefined) update.description = description?.trim() || null;
    if (discountValue !== undefined) update.discountValue = Number(discountValue);
    if ((audience !== undefined && !["customer", "provider", "both"].includes(audience)) ||
        (oneUsePerUser !== undefined && typeof oneUsePerUser !== "boolean") ||
        (maxUses != null && (!Number.isInteger(Number(maxUses)) || Number(maxUses) < 1 || Number(maxUses) > 10_000_000))) {
      return res.status(400).json({ error: "Enter a valid promo audience, per-account limit and maximum uses" });
    }
    if (audience !== undefined) update.audience = audience;
    if (oneUsePerUser !== undefined) update.oneUsePerUser = oneUsePerUser;
    if (maxUses !== undefined) update.maxUses = maxUses == null ? null : Number(maxUses);
    if (minBookingValue !== undefined) update.minBookingValue = minBookingValue == null ? null : Number(minBookingValue);
    if (maxDiscountAmount !== undefined) update.maxDiscountAmount = maxDiscountAmount == null ? null : Number(maxDiscountAmount);
    if (isActive !== undefined) update.isActive = Boolean(isActive);
    if (validFrom !== undefined) update.validFrom = validFrom ? new Date(validFrom) : null;
    if (validUntil !== undefined) update.validUntil = validUntil ? new Date(validUntil) : null;

    await db.update(promotionsTable).set(update).where(eq(promotionsTable.id, req.params.id));
    const updated = await db.query.promotionsTable.findFirst({ where: eq(promotionsTable.id, req.params.id) });
    await logAdminAction(req, "promotion_updated", "promotion", req.params.id, update);
    return res.json({ promotion: updated });
  } catch (e) {
    return res.status(500).json({ error: "Failed to update promotion" });
  }
});

router.delete("/promotions/:id", requirePermission("promotions.write"), async (req: AuthRequest, res) => {
  try {
    const promo = await db.query.promotionsTable.findFirst({ where: eq(promotionsTable.id, req.params.id) });
    await db.delete(promotionsTable).where(eq(promotionsTable.id, req.params.id));
    await logAdminAction(req, "promotion_deleted", "promotion", req.params.id, { code: promo?.code });
    return res.json({ success: true });
  } catch (e) {
    return res.status(500).json({ error: "Failed to delete promotion" });
  }
});

// Validate a promo code (public)
router.post("/promotions/validate", requireAuth, async (req, res) => {
  try {
    const { code, bookingValue } = req.body as { code?: string; bookingValue?: number };
    if (!code?.trim()) return res.status(400).json({ error: "Code required" });

    const promo = await db.query.promotionsTable.findFirst({ where: eq(promotionsTable.code, code.trim().toUpperCase()) });
    if (!promo || !promo.isActive) return res.status(404).json({ error: "Invalid or inactive promo code" });
    const { user } = req as AuthRequest;
    if (!promoAudienceAllows(promo.audience, user!.role)) return res.status(403).json({ error: "This promo is unavailable for your account type" });
    if (promo.oneUsePerUser && await hasPromoBookingRedemption(db, promo.id, user!.userId)) {
      return res.status(409).json({ error: "You have already used this promo code" });
    }
    const now = new Date();
    if (promo.validFrom && promo.validFrom > now) return res.status(400).json({ error: "Promo code is not yet valid" });
    if (promo.validUntil && promo.validUntil < now) return res.status(400).json({ error: "Promo code has expired" });
    if (promo.maxUses && (promo.usedCount || 0) >= promo.maxUses) return res.status(400).json({ error: "Promo code has reached its usage limit" });

    const discountAmount = calculateBillingDiscount(promo, Number(bookingValue || 0));

    return res.json({ valid: true, promotion: promo, discountAmount });
  } catch (e) {
    return res.status(500).json({ error: "Failed to validate promo code" });
  }
});

// ── Broadcast Push Notification ───────────────────────────────────────────────
router.post("/broadcast-push", requirePermission("notifications.write"), async (req: AuthRequest, res) => {
  try {
    const { title, body, audience } = req.body as { title?: string; body?: string; audience?: string };
    const cleanTitle = String(title || "").trim();
    const cleanBody = String(body || "").trim();
    if (!cleanTitle || !cleanBody) return res.status(400).json({ error: "title and body are required" });

    // The legacy UI submits singular values (customer/provider), while the
    // primary broadcast page uses plural values. Normalize both safely; never
    // fall back an unknown value to the much broader "all" audience.
    const audienceMap: Record<string, "all" | "customers" | "providers"> = {
      all: "all",
      customer: "customers",
      customers: "customers",
      provider: "providers",
      providers: "providers",
    };
    const aud = audienceMap[String(audience || "").trim().toLowerCase()];
    if (!aud) return res.status(400).json({ error: "Invalid audience" });

    const audienceCondition = aud === "customers"
      ? eq(usersTable.role, "customer")
      : aud === "providers"
        ? eq(usersTable.role, "provider")
        : inArray(usersTable.role, ["customer", "provider"]);
    const users = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(and(
        audienceCondition,
        eq(usersTable.isBlocked, false),
        eq(usersTable.isDeactivated, false),
      ));

    const broadcastId = generateId();
    const delivery = await notifyUsers(users.map((user) => user.id), {
      title: cleanTitle,
      body: cleanBody,
      type: "system",
      link: "/notifications",
      data: { type: "system", broadcastId, audience: aud, source: "admin_broadcast" },
    });

    await db.insert(adminBroadcastsTable).values({
      id: broadcastId,
      title: cleanTitle,
      message: cleanBody,
      audience: aud,
      createdBy: req.user!.userId,
      sentCount: delivery.created,
      createdAt: new Date(),
    });
    await logAdminAction(req, "broadcast_push_sent", "broadcast", broadcastId, { audience: aud, delivery });

    return res.json({
      sent: delivery.pushAccepted,
      audience: aud,
      tokenCount: delivery.withPushToken,
      inAppCount: delivery.created,
      onlineCount: delivery.onlineRecipients,
      failedCount: delivery.pushFailed,
      delivery,
    });
  } catch (e) {
    logger.error({ err: e }, "admin broadcast push error");
    return res.status(500).json({ error: "Failed to send broadcast" });
  }
});

router.get("/broadcast-push/history", requirePermission("notifications.read"), async (_req, res) => {
  try {
    const history = await db.select().from(adminBroadcastsTable).orderBy(desc(adminBroadcastsTable.createdAt)).limit(50);
    return res.json({ history });
  } catch (e) {
    return res.status(500).json({ error: "Failed to load broadcast history" });
  }
});

// ─── Inactive Account Review Queue ───────────────────────────────────────────

router.get("/inactive-accounts", requirePermission("users.read"), async (req: AuthRequest, res) => {
  try {
    const startedAt = Date.now();
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const where = and(
      eq(usersTable.inactivityState, "review"),
      eq(usersTable.accountStatus, "active"),
      eq(usersTable.isDeactivated, false),
      eq(usersTable.isBlocked, false),
    );
    const [rows, [countRow]] = await Promise.all([
      db
        .select()
        .from(usersTable)
        .where(where)
        .orderBy(usersTable.lastActiveAt)
        .limit(limit)
        .offset(offset),
      db.select({ total: sql<number>`count(*)::int` }).from(usersTable).where(where),
    ]);
    const total = Number(countRow?.total || 0);
    res.setHeader("Server-Timing", `inactive-accounts;dur=${Date.now() - startedAt}`);
    return res.json({
      items: rows.map(safeUserAllowlist),
      total,
      limit,
      offset,
      summary: { reviewQueue: total },
      durationMs: Date.now() - startedAt,
    });
  } catch (e) {
    logger.error({ err: e }, "inactive accounts error");
    return res.status(500).json({ error: "Failed to load inactive accounts" });
  }
});

// ─── Sidebar Counts ──────────────────────────────────────────────────────────

router.get("/sidebar-counts", requirePermission("dashboard.read"), async (req: AuthRequest, res) => {
  try {
    const startedAt = Date.now();
    const adminId = req.user!.userId;
    const can = (permission: string) => hasAdminPermission(req.user!, permission);

    // Keep the badge snapshot authoritative while avoiding fourteen separate
    // Neon round trips on every admin route change. PostgreSQL can execute the
    // indexed scalar counts inside one request and return one consistent view.
    const result = await db.execute<{
      pending_verifications: number;
      pending_document_renewals: number;
      pending_commission_payments: number;
      pending_withdrawals: number;
      pending_refunds: number;
      open_support_tickets: number;
      pending_rate_requests: number;
      pending_subscriptions: number;
      pending_service_requests: number;
      pending_deletion_requests: number;
      inactive_accounts_for_review: number;
      open_reported_issues: number;
      overdue_negotiations: number;
      unread_notifications: number;
    }>(sql`
      SELECT
        CASE WHEN ${can("verification.read")} THEN (SELECT count(*)::int FROM users WHERE role = 'provider' AND verification_status IN ('pending', 'in_process')) ELSE 0 END AS pending_verifications,
        CASE WHEN ${can("verification.read")} THEN (SELECT count(*)::int FROM provider_document_update_requests WHERE status = 'pending') ELSE 0 END AS pending_document_renewals,
        CASE WHEN ${can("finance.read")} THEN (SELECT count(*)::int FROM commission_payments WHERE status = 'pending') ELSE 0 END AS pending_commission_payments,
        CASE WHEN ${can("finance.read")} THEN (SELECT count(*)::int FROM withdrawal_requests WHERE status = 'pending') ELSE 0 END AS pending_withdrawals,
        CASE WHEN ${can("finance.read")} THEN (SELECT count(*)::int FROM refund_requests WHERE status = 'pending') ELSE 0 END AS pending_refunds,
        CASE WHEN ${can("complaints.read")} THEN (SELECT count(*)::int FROM support_tickets WHERE status IN ('open', 'in_progress')) ELSE 0 END AS open_support_tickets,
        CASE WHEN ${can("verification.read")} THEN (SELECT count(*)::int FROM hourly_rate_requests WHERE status = 'pending') ELSE 0 END AS pending_rate_requests,
        CASE WHEN ${can("finance.read")} THEN (SELECT count(*)::int FROM user_subscriptions WHERE status = 'pending') ELSE 0 END AS pending_subscriptions,
        CASE WHEN ${can("operations.read")} THEN (SELECT count(*)::int FROM service_add_requests WHERE status = 'pending') ELSE 0 END AS pending_service_requests,
        CASE WHEN ${can("operations.read")} THEN (SELECT count(*)::int FROM account_deletion_requests WHERE status = 'pending') ELSE 0 END AS pending_deletion_requests,
        CASE WHEN ${can("users.read")} THEN (SELECT count(*)::int FROM users
          WHERE inactivity_state = 'review'
            AND account_status = 'active'
            AND is_deactivated = false
            AND is_blocked = false) ELSE 0 END AS inactive_accounts_for_review,
        CASE WHEN ${can("support.read")} THEN (SELECT count(*)::int FROM report_issues WHERE status IN ('open', 'under_review')) ELSE 0 END AS open_reported_issues,
        CASE WHEN ${can("operations.read")} THEN (SELECT count(*)::int FROM negotiations
          WHERE status IN ('customer_offer', 'provider_counter')
            AND expires_at IS NOT NULL
            AND expires_at <= CURRENT_TIMESTAMP) ELSE 0 END AS overdue_negotiations,
        CASE WHEN ${can("notifications.read")} THEN (SELECT count(*)::int FROM admin_notifications
          WHERE ${adminNotificationVisibility(req.user!)}
            AND NOT (COALESCE(read_by_admin_ids, '[]'::jsonb) @> jsonb_build_array(${adminId}::text))) ELSE 0 END AS unread_notifications
    `);
    const row = result.rows[0];
    const count = (value: unknown) => Number(value || 0);

    res.setHeader("Server-Timing", `sidebar-counts;dur=${Date.now() - startedAt}`);
    return res.json({
      counts: {
        pendingVerifications: count(row?.pending_verifications),
        pendingDocumentRenewals: count(row?.pending_document_renewals),
        pendingCommissionPayments: count(row?.pending_commission_payments),
        pendingWithdrawals: count(row?.pending_withdrawals),
        pendingRefunds: count(row?.pending_refunds),
        openSupportTickets: count(row?.open_support_tickets),
        pendingRateRequests: count(row?.pending_rate_requests),
        pendingSubscriptions: count(row?.pending_subscriptions),
        pendingServiceRequests: count(row?.pending_service_requests),
        pendingDeletionRequests: count(row?.pending_deletion_requests),
        inactiveAccountsForReview: count(row?.inactive_accounts_for_review),
        openReportedIssues: count(row?.open_reported_issues),
        overdueNegotiations: count(row?.overdue_negotiations),
        unreadNotifications: count(row?.unread_notifications),
      },
      durationMs: Date.now() - startedAt,
    });
  } catch (e) {
    logger.error({ err: e }, "sidebar counts error");
    return res.status(500).json({ error: "Failed to load sidebar counts" });
  }
});

// ─── Admin Blacklist ──────────────────────────────────────────────────────────

router.get("/blacklist", requireSuperAdmin, async (_req, res) => {
  try {
    const entries = await db
      .select({
        id: adminBlacklistTable.id,
        type: adminBlacklistTable.type,
        value: adminBlacklistTable.value,
        reason: adminBlacklistTable.reason,
        addedBy: adminBlacklistTable.addedBy,
        isActive: adminBlacklistTable.isActive,
        createdAt: adminBlacklistTable.createdAt,
        addedByName: usersTable.name,
      })
      .from(adminBlacklistTable)
      .leftJoin(usersTable, eq(adminBlacklistTable.addedBy, usersTable.id))
      .orderBy(desc(adminBlacklistTable.createdAt));
    return res.json({ entries });
  } catch (e) {
    logger.error({ err: e }, "blacklist fetch error");
    return res.status(500).json({ error: "Failed to load blacklist" });
  }
});

router.post("/blacklist", requireSuperAdmin, async (req: AuthRequest, res) => {
  try {
    const { type, value, reason } = req.body as { type: string; value: string; reason?: string };
    if (!type || !value?.trim()) {
      return res.status(400).json({ error: "type and value are required" });
    }
    if (!["phone", "email"].includes(type)) {
      return res.status(400).json({ error: "type must be 'phone' or 'email'" });
    }

    const entry = {
      id: generateId(),
      type,
      value: value.trim().toLowerCase(),
      reason: reason?.trim() || null,
      addedBy: req.user!.userId,
      isActive: true,
    };
    await db.insert(adminBlacklistTable).values(entry);
    await logAdminAction(req, "blacklist_add", "blacklist", entry.id, { type, value: entry.value });
    return res.json({ entry });
  } catch (e) {
    logger.error({ err: e }, "blacklist add error");
    return res.status(500).json({ error: "Failed to add to blacklist" });
  }
});

router.patch("/blacklist/:id/toggle", requireSuperAdmin, async (req: AuthRequest, res) => {
  try {
    const entry = await db.query.adminBlacklistTable.findFirst({
      where: eq(adminBlacklistTable.id, req.params.id),
    });
    if (!entry) return res.status(404).json({ error: "Entry not found" });

    await db
      .update(adminBlacklistTable)
      .set({ isActive: !entry.isActive })
      .where(eq(adminBlacklistTable.id, req.params.id));

    await logAdminAction(req, entry.isActive ? "blacklist_disable" : "blacklist_enable", "blacklist", entry.id);
    return res.json({ success: true, isActive: !entry.isActive });
  } catch (e) {
    logger.error({ err: e }, "blacklist toggle error");
    return res.status(500).json({ error: "Failed to toggle blacklist entry" });
  }
});

router.delete("/blacklist/:id", requireSuperAdmin, async (req: AuthRequest, res) => {
  try {
    await db.delete(adminBlacklistTable).where(eq(adminBlacklistTable.id, req.params.id));
    await logAdminAction(req, "blacklist_remove", "blacklist", req.params.id);
    return res.json({ success: true });
  } catch (e) {
    logger.error({ err: e }, "blacklist delete error");
    return res.status(500).json({ error: "Failed to remove blacklist entry" });
  }
});

// ============================================================
// GLOBAL SEARCH — searches across users, providers, bookings,
// negotiations, invoices, notifications, complaints, broadcasts.
// Supports lookup by ID, phone, email, name, address, service.
// ============================================================
router.get("/search", requirePermission("users.read"), async (req: AuthRequest, res) => {
  try {
    const raw = String(req.query.q ?? "").trim().slice(0, 120);
    if (raw.length < 2) {
      return res.json({ query: raw, results: { users: [], bookings: [], negotiations: [], invoices: [], notifications: [], complaints: [], broadcasts: [] } });
    }
    const q = raw;
    const like = `%${q}%`;
    const PER = 8;

    const [users, bookings, negs, invs, notes, complaints, broadcasts] = await Promise.all([
      // Administrators are visible only to super admins.
      db.select({
        id: usersTable.id, publicId: usersTable.publicId, name: usersTable.name, phone: usersTable.phone,
        email: usersTable.email, role: usersTable.role,
        isBlocked: usersTable.isBlocked, isDeactivated: usersTable.isDeactivated,
        verificationStatus: usersTable.verificationStatus,
      })
        .from(usersTable)
        .where(and(
          req.user!.adminRole === "super_admin" ? undefined : ne(usersTable.role, "admin"),
          or(
            eq(usersTable.id, q),
            ilike(usersTable.publicId, like),
            ilike(usersTable.name, like),
            ilike(usersTable.phone, like),
            ilike(usersTable.email, like),
            ilike(usersTable.referralCode, like),
          ),
        ))
        .limit(PER),

      // Bookings — match by id, publicId, service, address, customer/provider name
      hasAdminPermission(req.user!, "bookings.read") ? db.select({
        id: bookingsTable.id, publicId: bookingsTable.publicId,
        service: bookingsTable.service, status: bookingsTable.status,
        customerName: bookingsTable.customerName, providerName: bookingsTable.providerName,
        customerPhone: bookingsTable.customerPhone, providerPhone: bookingsTable.providerPhone,
        address: bookingsTable.address, price: bookingsTable.price,
        scheduledDate: bookingsTable.scheduledDate, createdAt: bookingsTable.createdAt,
      })
        .from(bookingsTable)
        .where(or(
          eq(bookingsTable.id, q),
          ilike(bookingsTable.publicId ?? sql`''`, like),
          ilike(bookingsTable.service, like),
          ilike(bookingsTable.address ?? sql`''`, like),
          ilike(bookingsTable.customerName ?? sql`''`, like),
          ilike(bookingsTable.providerName ?? sql`''`, like),
          ilike(bookingsTable.customerPhone ?? sql`''`, like),
          ilike(bookingsTable.providerPhone ?? sql`''`, like),
        ))
        .orderBy(desc(bookingsTable.createdAt))
        .limit(PER) : [],

      // Negotiations / offers
      hasAdminPermission(req.user!, "operations.read") ? db.select({
        id: negotiationsTable.id, customerId: negotiationsTable.customerId,
        providerId: negotiationsTable.providerId, status: negotiationsTable.status,
        customerOffer: negotiationsTable.customerOffer, providerCounter: negotiationsTable.providerCounter,
        service: negotiationsTable.service, createdAt: negotiationsTable.createdAt,
      })
        .from(negotiationsTable)
        .where(or(
          eq(negotiationsTable.id, q),
          eq(negotiationsTable.customerId, q),
          eq(negotiationsTable.providerId, q),
          ilike(negotiationsTable.service ?? sql`''`, like),
        ))
        .orderBy(desc(negotiationsTable.createdAt))
        .limit(PER) : [],

      // Invoices
      hasAdminPermission(req.user!, "finance.read") ? db.select()
        .from(invoicesTable)
        .where(or(
          eq(invoicesTable.id, q),
          ilike(invoicesTable.invoiceNumber, like),
          eq(invoicesTable.bookingId, q),
          eq(invoicesTable.customerId, q),
          eq(invoicesTable.providerId, q),
        ))
        .orderBy(desc(invoicesTable.createdAt))
        .limit(PER) : [],

      // Notifications
      hasAdminPermission(req.user!, "notifications.read") ? db.select({
        id: notificationsTable.id, userId: notificationsTable.userId,
        title: notificationsTable.title, body: notificationsTable.body,
        type: notificationsTable.type, isRead: notificationsTable.isRead,
        createdAt: notificationsTable.createdAt,
      })
        .from(notificationsTable)
        .where(or(
          eq(notificationsTable.id, q),
          eq(notificationsTable.userId, q),
          ilike(notificationsTable.title ?? sql`''`, like),
          ilike(notificationsTable.body ?? sql`''`, like),
        ))
        .orderBy(desc(notificationsTable.createdAt))
        .limit(PER) : [],

      // Complaints / Support tickets
      hasAdminPermission(req.user!, "complaints.read") ? db.select()
        .from(supportTicketsTable)
        .where(or(
          eq(supportTicketsTable.id, q),
          eq(supportTicketsTable.userId, q),
          ilike(supportTicketsTable.subject ?? sql`''`, like),
          ilike(supportTicketsTable.message ?? sql`''`, like),
        ))
        .orderBy(desc(supportTicketsTable.createdAt))
        .limit(PER) : [],

      // Broadcast requests
      hasAdminPermission(req.user!, "operations.read") ? db.select()
        .from(broadcastRequestsTable)
        .where(or(
          eq(broadcastRequestsTable.id, q),
          eq(broadcastRequestsTable.customerId, q),
          ilike(broadcastRequestsTable.service ?? sql`''`, like),
          ilike(broadcastRequestsTable.address ?? sql`''`, like),
        ))
        .orderBy(desc(broadcastRequestsTable.createdAt))
        .limit(PER) : [],
    ]);

    return res.json({
      query: q,
      results: {
        users: users.map((u) => ({ ...u, kind: u.role })),
        bookings,
        negotiations: negs,
        invoices: invs,
        notifications: notes,
        complaints,
        broadcasts,
      },
      counts: {
        users: users.length, bookings: bookings.length, negotiations: negs.length,
        invoices: invs.length, notifications: notes.length, complaints: complaints.length,
        broadcasts: broadcasts.length,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "admin global search error");
    return res.status(500).json({ error: "Search failed" });
  }
});

// ============================================================
// USER FULL ACTIVITY — single endpoint that returns every linked
// piece of data for one user (customer or provider).
// ============================================================
router.get("/users/:id/activity", requirePermission("users.read"), async (req: AuthRequest, res) => {
  try {
    const userId = req.params.id;
    const user = await db.query.usersTable.findFirst({
      where: and(
        eq(usersTable.id, userId),
        req.user!.adminRole === "super_admin" ? undefined : ne(usersTable.role, "admin"),
      ),
    });
    if (!user) return res.status(404).json({ error: "User not found" });

    const isProvider = user.role === "provider";
    const capabilities = userActivityCapabilities(req.user!);
    const focusedNotification = typeof req.query.notification === "string" ? req.query.notification.trim().slice(0, 120) : "";

    const [
      bookingsAsCustomer,
      bookingsAsProvider,
      negotiationsAsCustomer,
      negotiationsAsProvider,
      notifications,
      tickets,
      reviewsGiven,
      reviewsReceived,
      invoices,
      commissions,
      withdrawals,
      refunds,
      logins,
      broadcastsCreated,
      documents,
      reportsFiled,
      reportsAgainst,
      auditTrail,
      rateRequests,
      chats,
    ] = await Promise.all([
      capabilities.bookings ? db.select().from(bookingsTable).where(eq(bookingsTable.customerId, userId)).orderBy(desc(bookingsTable.createdAt)).limit(200) : [],
      capabilities.bookings ? db.select().from(bookingsTable).where(eq(bookingsTable.providerId, userId)).orderBy(desc(bookingsTable.createdAt)).limit(200) : [],
      capabilities.bookings ? db.select().from(negotiationsTable).where(eq(negotiationsTable.customerId, userId)).orderBy(desc(negotiationsTable.createdAt)).limit(100) : [],
      capabilities.bookings ? db.select().from(negotiationsTable).where(eq(negotiationsTable.providerId, userId)).orderBy(desc(negotiationsTable.createdAt)).limit(100) : [],
      capabilities.notifications ? db.select().from(notificationsTable).where(and(
        eq(notificationsTable.userId, userId),
        focusedNotification ? eq(notificationsTable.id, focusedNotification) : undefined,
      )).orderBy(desc(notificationsTable.createdAt)).limit(100) : [],
      capabilities.support ? db.select().from(supportTicketsTable).where(eq(supportTicketsTable.userId, userId)).orderBy(desc(supportTicketsTable.createdAt)).limit(50) : [],
      capabilities.support ? db.select().from(reviewsTable).where(eq(reviewsTable.reviewerId, userId)).orderBy(desc(reviewsTable.createdAt)).limit(50).catch(() => []) : [],
      capabilities.support ? db.select().from(reviewsTable).where(eq(reviewsTable.reviewedId, userId)).orderBy(desc(reviewsTable.createdAt)).limit(50).catch(() => []) : [],
      capabilities.finance ? db.select().from(invoicesTable).where(or(eq(invoicesTable.customerId, userId), eq(invoicesTable.providerId, userId))).orderBy(desc(invoicesTable.createdAt)).limit(100).catch(() => []) : [],
      isProvider && capabilities.finance ? db.select().from(commissionPaymentsTable).where(eq(commissionPaymentsTable.providerId, userId)).orderBy(desc(commissionPaymentsTable.createdAt)).limit(100) : [],
      isProvider && capabilities.finance ? db.select().from(withdrawalRequestsTable).where(eq(withdrawalRequestsTable.providerId, userId)).orderBy(desc(withdrawalRequestsTable.createdAt)).limit(50) : [],
      !isProvider && capabilities.finance ? db.select().from(refundRequestsTable).where(eq(refundRequestsTable.customerId, userId)).orderBy(desc(refundRequestsTable.createdAt)).limit(50) : [],
      capabilities.audit ? db.select().from(loginHistoryTable).where(eq(loginHistoryTable.userId, userId)).orderBy(desc(loginHistoryTable.createdAt)).limit(50).catch(() => []) : [],
      !isProvider && capabilities.broadcasts ? db.select().from(broadcastRequestsTable).where(eq(broadcastRequestsTable.customerId, userId)).orderBy(desc(broadcastRequestsTable.createdAt)).limit(100) : [],
      isProvider && capabilities.verification ? db.select().from(providerDocumentsTable).where(eq(providerDocumentsTable.providerId, userId)) : [],
      capabilities.support ? db.select().from(reportIssuesTable).where(eq(reportIssuesTable.reporterId, userId)).orderBy(desc(reportIssuesTable.createdAt)).limit(50).catch(() => []) : [],
      capabilities.support ? db.select().from(reportIssuesTable).where(eq(reportIssuesTable.reportedId, userId)).orderBy(desc(reportIssuesTable.createdAt)).limit(50).catch(() => []) : [],
      capabilities.audit ? db.select().from(auditLogTable).where(or(eq(auditLogTable.adminId, userId), eq(auditLogTable.targetId, userId))).orderBy(desc(auditLogTable.createdAt)).limit(100).catch(() => []) : [],
      isProvider && capabilities.verification ? db.select().from(hourlyRateRequestsTable).where(eq(hourlyRateRequestsTable.providerId, userId)).orderBy(desc(hourlyRateRequestsTable.createdAt)).limit(50).catch(() => []) : [],
      capabilities.support ? db.select({
        id: chatsTable.id,
        participant1Id: chatsTable.participant1Id,
        participant1Name: chatsTable.participant1Name,
        participant2Id: chatsTable.participant2Id,
        participant2Name: chatsTable.participant2Name,
        bookingId: chatsTable.bookingId,
        service: chatsTable.service,
        isLocked: chatsTable.isLocked,
        createdAt: chatsTable.createdAt,
      }).from(chatsTable).where(or(eq(chatsTable.participant1Id, userId), eq(chatsTable.participant2Id, userId))).orderBy(desc(chatsTable.createdAt)).limit(50).catch(() => []) : [],
    ]);

    const bookings = isProvider ? bookingsAsProvider : bookingsAsCustomer;
    const negotiations = isProvider ? negotiationsAsProvider : negotiationsAsCustomer;

    // Roll-up stats
    const total = bookings.length;
    const completed = bookings.filter((b: any) => b.status === "completed").length;
    const cancelled = bookings.filter((b: any) => b.status === "cancelled").length;
    const active = bookings.filter((b: any) => ["pending", "accepted", "in_progress", "on_the_way", "arrived", "started"].includes(b.status)).length;
    const completedBookings = bookings.filter((b: any) => b.status === "completed");
    const grossVolume = completedBookings.reduce((s: number, b: any) => s + Number(b.price ?? 0), 0);
    const commissionPaidTotal = (commissions as any[]).filter((c) => c.status === "paid").reduce((s: number, c: any) => s + Number(c.amount ?? 0), 0);

    return res.json({
      user: safeUserAllowlist(user),
      capabilities,
      stats: {
        totalBookings: total,
        active,
        completed,
        cancelled,
        totalAmount: grossVolume,
        offersSubmitted: negotiations.length,
        offersAccepted: negotiations.filter((n: any) => n.status === "accepted").length,
        offersRejected: negotiations.filter((n: any) => n.status === "rejected").length,
        notifications: notifications.length,
        complaints: tickets.length,
        reportsFiled: (reportsFiled as any[]).length,
        reportsAgainst: (reportsAgainst as any[]).length,
        openReportsAgainst: (reportsAgainst as any[]).filter((r) => r.status === "open" || r.status === "under_review").length,
        documentsCount: (documents as any[]).length,
        expiredDocuments: (documents as any[]).filter((d) => d.expiresAt && !d.expiryNotApplicable && new Date(d.expiresAt).getTime() < Date.now()).length,
        pendingDocuments: (documents as any[]).filter((d) => d.status === "pending").length,
        grossEarnings: isProvider ? grossVolume : 0,
        spending: !isProvider ? grossVolume : 0,
        commissionPaidTotal,
      },
      bookings,
      negotiations,
      notifications,
      complaints: tickets,
      reviewsGiven,
      reviewsReceived,
      invoices,
      commissions,
      withdrawals,
      refunds,
      loginHistory: logins,
      broadcasts: broadcastsCreated,
      documents,
      reportsFiled,
      reportsAgainst,
      auditTrail,
      rateRequests,
      chats,
    });
  } catch (error) {
    logger.error({ err: error }, "admin user activity error");
    return res.status(500).json({ error: "Failed to load user activity" });
  }
});

// ─── Invoices list ───────────────────────────────────────────────────────────
router.get("/invoices", requirePermission("finance.read"), async (req: AuthRequest, res) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "all";
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 120) : "";
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;
    const validStatuses = ["all", "issued", "paid", "disputed", "cancelled"];
    if (!validStatuses.includes(status)) return res.status(400).json({ error: "Invalid invoice status filter" });

    const like = `%${search}%`;
    const whereClause = and(
      status !== "all" ? eq(invoicesTable.status, status) : undefined,
      search ? or(
        ilike(invoicesTable.invoiceNumber, like),
        ilike(invoicesTable.customerName, like),
        ilike(invoicesTable.providerName, like),
        ilike(invoicesTable.service, like),
        ilike(invoicesTable.address, like),
        ilike(invoicesTable.bookingPublicId, like),
      ) : undefined,
    );

    const [invoices, total, statsRows] = await Promise.all([
      db.select()
        .from(invoicesTable)
        .where(whereClause)
        .orderBy(desc(invoicesTable.createdAt))
        .limit(limit)
        .offset(offset),
      db.$count(invoicesTable, whereClause),
      db.select({
        totalInvoices: sql<number>`count(*)::int`,
        issued: sql<number>`count(*) filter (where ${invoicesTable.status} = 'issued')::int`,
        totalRevenue: sql<number>`coalesce(sum(${invoicesTable.totalAmount}),0)::int`,
        totalCommission: sql<number>`coalesce(sum(${invoicesTable.commissionAmount}),0)::int`,
      }).from(invoicesTable).where(whereClause),
    ]);

    const stats = statsRows[0] || { totalInvoices: 0, issued: 0, totalRevenue: 0, totalCommission: 0 };
    return res.json({
      invoices,
      total: Number(total || 0),
      page,
      limit,
      stats: {
        totalInvoices: Number(stats.totalInvoices || 0),
        issued: Number(stats.issued || 0),
        totalRevenue: Number(stats.totalRevenue || 0),
        totalCommission: Number(stats.totalCommission || 0),
      },
    });
  } catch (err) {
    logger.error({ err }, "admin invoices list error");
    return res.status(500).json({ error: "Failed to load invoices" });
  }
});

// ─── Bulk Email ───────────────────────────────────────────────────────────────
// Send a custom email to a filtered set of users (by role, IDs, or all).
// Rate-limited to 500 recipients per call to protect SMTP quota.
router.post("/bulk-email", requirePermission("users.write"), async (req: AuthRequest, res) => {
  try {
    const {
      subject,
      message,
      audience,        // "all" | "customers" | "providers"
      targetUserIds,   // optional string[]
    } = req.body as {
      subject?: string;
      message?: string;
      audience?: string;
      targetUserIds?: string[];
    };

    if (!subject?.trim()) return res.status(400).json({ error: "Subject is required" });
    if (!message?.trim()) return res.status(400).json({ error: "Message body is required" });

    const safeSubject = subject.trim();
    const safeMessage = message.trim();
    const normalizedIds = Array.isArray(targetUserIds)
      ? Array.from(new Set(targetUserIds.map((v) => String(v).trim()).filter(Boolean)))
      : [];

    let recipients: { id: string; email: string; name: string }[] = [];

    if (normalizedIds.length > 0) {
      const rows = await db
        .select({ id: usersTable.id, email: usersTable.email, name: usersTable.name })
        .from(usersTable)
        .where(sql`${usersTable.id} = ANY(ARRAY[${sql.join(normalizedIds.map((id) => sql`${id}`), sql`, `)}]::text[])`);
      recipients = rows.filter((r) => r.email) as { id: string; email: string; name: string }[];
    } else {
      const roleFilter =
        audience === "customers"
          ? eq(usersTable.role, "customer")
          : audience === "providers"
            ? eq(usersTable.role, "provider")
            : undefined;
      const rows = await db
        .select({ id: usersTable.id, email: usersTable.email, name: usersTable.name })
        .from(usersTable)
        .where(and(roleFilter, sql`${usersTable.email} IS NOT NULL`))
        .limit(500);
      recipients = rows.filter((r) => r.email) as { id: string; email: string; name: string }[];
    }

    if (recipients.length === 0) {
      return res.status(400).json({ error: "No recipients with email addresses found" });
    }

    // Build styled email HTML (reuse Athoo brand template)
    const buildHtml = (name: string) => `
      <div style="font-family:Inter,Arial,sans-serif;background:#F4F6FB;padding:32px">
        <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;box-shadow:0 4px 20px rgba(0,0,0,.06)">
          <h1 style="margin:0 0 4px;color:#1A6EE0;font-size:22px">Athoo</h1>
          <p style="margin:0 0 24px;color:#475569;font-size:13px">Pakistani home services marketplace</p>
          <p style="margin:0 0 16px;color:#334155">Hi ${name},</p>
          <div style="color:#334155;line-height:1.7;white-space:pre-wrap">${safeMessage.replace(/\n/g, "<br/>")}</div>
          <p style="margin:28px 0 0;color:#94A3B8;font-size:12px">You received this because you are registered on Athoo. Contact support@athoo.pk if you have questions.</p>
        </div>
      </div>`;

    // Send sequentially in small batches to avoid SMTP timeouts
    let sent = 0;
    let failed = 0;
    for (const recipient of recipients) {
      const result = await sendEmail({
        to: recipient.email,
        subject: safeSubject,
        html: buildHtml(recipient.name || "Athoo User"),
        text: `Hi ${recipient.name || "Athoo User"},\n\n${safeMessage}\n\nAthoo Team`,
      });
      if (result.ok) sent++;
      else failed++;
    }

    await logAdminAction(req, "bulk_email_sent", "users", undefined, {
      subject: safeSubject,
      audience: audience || "specific",
      recipientCount: recipients.length,
      sent,
      failed,
    });

    return res.json({ success: true, total: recipients.length, sent, failed });
  } catch (err) {
    logger.error({ err }, "admin bulk-email error");
    return res.status(500).json({ error: "Failed to send bulk email" });
  }
});

// ─── Test Email ───────────────────────────────────────────────────────────────
router.post("/settings/test-email", requireSuperAdmin, async (req: AuthRequest, res) => {
  try {
    const admin = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    const toAddress = admin?.email;
    if (!toAddress) {
      return res.status(400).json({ error: "Your admin account has no email address. Add one in your profile first." });
    }
    const result = await sendEmail({
      to: toAddress,
      subject: "Athoo – Test Email",
      html: `<div style="font-family:Inter,Arial,sans-serif;padding:32px;background:#F4F6FB"><div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px"><h1 style="color:#1A6EE0">Athoo</h1><h2 style="color:#0F172A">Test email ✅</h2><p style="color:#334155">Your SMTP configuration is working correctly. This test was triggered from the Athoo Admin Panel by <strong>${admin?.name || "Admin"}</strong>.</p></div></div>`,
      text: `Your Athoo SMTP configuration is working correctly. Test triggered by ${admin?.name || "Admin"}.`,
    });
    return res.json({ ok: result.ok, channel: result.channel, to: toAddress });
  } catch (err) {
    logger.error({ err }, "test-email error");
    return res.status(500).json({ error: "Failed to send test email" });
  }
});

// ─── Invoice: admin adjust status ────────────────────────────────────────────
router.get("/invoices/:id/verification", requirePermission("finance.read"), async (req, res) => {
  const invoiceId = req.params.id;
  if (typeof invoiceId !== "string" || invoiceId.length > 128) {
    return res.status(400).json({ error: "Invalid invoice ID" });
  }
  try {
    const invoice = await db.query.invoicesTable.findFirst({
      columns: { invoiceNumber: true },
      where: eq(invoicesTable.id, invoiceId),
    });
    if (!invoice) return res.status(404).json({ error: "Invoice not found" });
    res.setHeader("Cache-Control", "no-store");
    return res.json({ verification: invoiceVerificationPayload(invoice.invoiceNumber) });
  } catch (err) {
    logger.error({ err }, "admin invoice verification error");
    return res.status(500).json({ error: "Unable to load invoice verification" });
  }
});

router.patch("/invoices/:id/status", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  try {
    const status = String(req.body?.status || "").trim();
    const reason = String(req.body?.reason || "").trim() || null;
    const validStatuses = ["issued", "paid", "disputed", "cancelled"];
    if (!validStatuses.includes(status)) return res.status(400).json({ error: `status must be one of: ${validStatuses.join(", ")}` });

    const invoice = await db.query.invoicesTable.findFirst({ where: eq(invoicesTable.id, req.params.id) });
    if (!invoice) return res.status(404).json({ error: "Invoice not found" });
    if (invoice.status === status) return res.json({ invoice, duplicate: true });
    const booking = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, invoice.bookingId) });
    if (!booking) return res.status(409).json({ error: "Invoice booking no longer exists" });

    const current = String(invoice.status || "issued");
    const allowed =
      (current === "issued" && ["paid", "disputed", "cancelled"].includes(status)) ||
      (current === "disputed" && ["issued", "paid", "cancelled"].includes(status));
    if (!allowed) return res.status(409).json({ error: `Invoice cannot move from ${current} to ${status}` });
    if (["disputed", "cancelled", "issued"].includes(status) && (!reason || reason.length < 5)) {
      return res.status(400).json({ error: "A reason of at least 5 characters is required for this invoice change" });
    }
    if (status === "paid" && !["paid", "received"].includes(String(booking.paymentStatus || "pending"))) {
      return res.status(409).json({ error: "Invoice cannot be marked paid until booking payment is recorded" });
    }
    if (status === "cancelled" && (booking.status !== "cancelled" || booking.paymentStatus !== "pending")) {
      return res.status(409).json({ error: "Only unpaid cancelled bookings can have cancelled invoices" });
    }

    const changed = await db.update(invoicesTable)
      .set({ status, updatedAt: new Date() })
      .where(and(eq(invoicesTable.id, invoice.id), eq(invoicesTable.status, current)))
      .returning();
    if (changed.length !== 1) return res.status(409).json({ error: "Invoice was changed by another request" });

    await logAdminAction(req, "invoice_status_updated", "invoice", invoice.id, {
      bookingId: invoice.bookingId, from: current, to: status, reason,
    });

    const invoiceAudience = [booking.customerId, booking.providerId].filter(
      (value): value is string => Boolean(value),
    );
    const invoiceMessages: Record<string, { title: string; body: string }> = {
      paid: {
        title: `Invoice ${invoice.invoiceNumber} marked paid`,
        body: reason || "The invoice for your booking was confirmed as paid by Athoo support.",
      },
      disputed: {
        title: `Invoice ${invoice.invoiceNumber} disputed`,
        body: reason || "A dispute was opened on this invoice. Athoo support will review it.",
      },
      cancelled: {
        title: `Invoice ${invoice.invoiceNumber} cancelled`,
        body: reason || "This invoice was cancelled; no payment is due.",
      },
      issued: {
        title: `Invoice ${invoice.invoiceNumber} reopened`,
        body: reason || "A previously disputed invoice was reopened and is awaiting payment.",
      },
    };
    const invoiceMessage = invoiceMessages[status];
    if (invoiceMessage) {
      void notifyUsers(invoiceAudience, {
        ...invoiceMessage,
        type: "system",
        link: `/bookings/${booking.id}`,
        data: { invoiceId: invoice.id, bookingId: booking.id, status, source: "admin" },
      }).catch(() => undefined);
    }

    return res.json({ invoice: changed[0], duplicate: false });
  } catch (err) {
    logger.error({ err }, "admin invoice status update error");
    return res.status(500).json({ error: "Failed to update invoice status" });
  }
});

router.get("/reviews", requirePermission("support.read"), async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const status = String(req.query.status || "all");
    const conditions = [] as any[];
    if (q) {
      const pattern = `%${q}%`;
      conditions.push(or(
        ilike(reviewsTable.reviewerName, pattern),
        ilike(reviewsTable.reviewedName, pattern),
        ilike(reviewsTable.review, pattern),
        ilike(reviewsTable.bookingId, pattern),
      ));
    }
    if (status === "hidden") conditions.push(eq(reviewsTable.isDisputed, true));
    if (status === "visible") conditions.push(eq(reviewsTable.isDisputed, false));
    const rows = await db.select({
      id: reviewsTable.id,
      bookingId: reviewsTable.bookingId,
      reviewerId: reviewsTable.reviewerId,
      reviewerName: reviewsTable.reviewerName,
      reviewedId: reviewsTable.reviewedId,
      reviewedName: reviewsTable.reviewedName,
      rating: reviewsTable.rating,
      review: reviewsTable.review,
      isDisputed: reviewsTable.isDisputed,
      disputeNote: reviewsTable.disputeNote,
      disputeResolvedAt: reviewsTable.disputeResolvedAt,
      createdAt: reviewsTable.createdAt,
      service: bookingsTable.service,
    }).from(reviewsTable)
      .innerJoin(bookingsTable, eq(bookingsTable.id, reviewsTable.bookingId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(reviewsTable.createdAt))
      .limit(250);
    return res.json({ reviews: rows });
  } catch (err) {
    logger.error({ err }, "admin reviews list error");
    return res.status(500).json({ error: "Failed to load reviews" });
  }
});

router.patch("/reviews/:id/moderation", requirePermission("support.write"), async (req: AuthRequest, res) => {
  try {
    const action = String(req.body?.action || "");
    const note = String(req.body?.note || "").trim();
    if (!['hide', 'restore'].includes(action)) return res.status(400).json({ error: "action must be hide or restore" });
    if (action === 'hide' && note.length < 5) return res.status(400).json({ error: "A moderation reason is required" });
    const [existing] = await db.select().from(reviewsTable).where(eq(reviewsTable.id, req.params.id));
    if (!existing) return res.status(404).json({ error: "Review not found" });
    const hidden = action === 'hide';
    await db.update(reviewsTable).set({
      isDisputed: hidden,
      disputeNote: hidden ? note : null,
      disputeResolvedAt: hidden ? null : new Date(),
      updatedAt: new Date(),
    }).where(eq(reviewsTable.id, existing.id));

    const [summary] = await db.select({
      average: sql<number>`round(avg(${reviewsTable.rating})::numeric, 0)`,
      count: sql<number>`count(*)::int`,
    }).from(reviewsTable).where(and(eq(reviewsTable.reviewedId, existing.reviewedId), eq(reviewsTable.isDisputed, false)));
    await db.update(usersTable).set({
      rating: Number(summary?.average || 0),
      ratingCount: Number(summary?.count || 0),
    }).where(eq(usersTable.id, existing.reviewedId));

    await logAdminAction(req, hidden ? "review_hidden" : "review_restored", "review", existing.id, {
      bookingId: existing.bookingId,
      providerId: existing.reviewedId,
      reason: hidden ? note : null,
    });
    const updated = await db.query.reviewsTable.findFirst({ where: eq(reviewsTable.id, existing.id) });
    return res.json({ review: updated });
  } catch (err) {
    logger.error({ err }, "admin review moderation error");
    return res.status(500).json({ error: "Failed to moderate review" });
  }
});

export default router;

