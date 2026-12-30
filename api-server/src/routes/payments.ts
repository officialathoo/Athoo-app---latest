import { parseReconciliationWindow, reconcileFinanceLedgerReport } from "../lib/financeReconciliation";
import { createPaymentAccount, updatePaymentAccount, removePaymentAccount, PaymentAccountError } from "../lib/paymentAccountMutations";
import { FinanceLedgerConflictError, recordFinanceLedgerEntry, isUniqueConflict } from "../lib/financeLedger";
import { sameFinancialRequest } from "../domain/financialRequestIdentity";
import { UPLOADED_IMAGE_TYPES } from "../lib/uploadContentPolicy";
import { parsePlainText } from "../lib/contentSecurity";
import { boundedWholeAmount } from "../domain/bookingAmounts";
import { commissionThresholdMask, providerCommissionLimit } from "../domain/commissionDeadline";
import { commissionBlockCleared } from "../domain/commissionDeadline";
import { normalizeStoredObjectPath } from "../lib/storageSecurity";
import { isCleanOwnedUploadObjectPath } from "../lib/verifiedUploads";
import { Router } from "express";
import { logger } from "../lib/logger";
import crypto from "crypto";
import { getPlatformSettings } from "../lib/admin";
import { notifyUser } from "../lib/notifications";
import { createAdminNotification } from "../lib/adminNotifications";
import { db } from "@workspace/db";
import {
  bookingPromoReimbursementsTable,
  commissionPaymentsTable,
  paymentAccountsTable,
  usersTable,
  auditLogTable,
} from "@workspace/db/schema";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  requireAuth,
  requireAuthAllowCommissionRecovery,
  requireAdmin,
  requirePermission,
  type AuthRequest,
} from "../middlewares/auth";
import { paymentAccountTextFields } from "../domain/paymentAccountFields";
import { canReviewCommissionPayment } from "../domain/financialPolicy";

const router = Router();
const id = () => crypto.randomUUID();
async function financeAdmin(req: AuthRequest) {
  const adminId = req.user!.userId;
  const adminUser = await db.query.usersTable.findFirst({ where: eq(usersTable.id, adminId), columns: { name: true } });
  return { id: adminId, name: adminUser?.name ?? "Admin", ip: req.ip ?? null };
}
function validSortOrder(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 2_147_483_647;
}

// LIST active payment accounts (any logged-in user can see where to pay)
router.get("/accounts", requireAuthAllowCommissionRecovery, async (_req, res) => {
  const rows = await db
    .select()
    .from(paymentAccountsTable)
    .where(eq(paymentAccountsTable.isActive, true))
    .orderBy(asc(paymentAccountsTable.sortOrder), asc(paymentAccountsTable.label));
  return res.json({ accounts: rows });
});

// LIST my commission payments
router.get("/me", requireAuthAllowCommissionRecovery, async (req: AuthRequest, res) => {
  const providerId = req.user!.userId;
  const [rows, provider, reservedRows] = await Promise.all([
    db.select().from(commissionPaymentsTable)
      .where(eq(commissionPaymentsTable.providerId, providerId))
      .orderBy(desc(commissionPaymentsTable.createdAt)),
    db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) }),
    db.select({ total: sql<number>`COALESCE(SUM(${commissionPaymentsTable.amount}), 0)` })
      .from(commissionPaymentsTable)
      .where(and(eq(commissionPaymentsTable.providerId, providerId), eq(commissionPaymentsTable.status, "pending"))),
  ]);
  const pendingCommission = Number(provider?.pendingCommission || 0);
  const reservedCommission = Number(reservedRows[0]?.total || 0);
  return res.json({
    payments: rows,
    pendingCommission,
    reservedCommission,
    availableToSubmit: Math.max(0, pendingCommission - reservedCommission),
  });
});

router.get("/promo-reimbursements", requireAuthAllowCommissionRecovery, async (req: AuthRequest, res) => {
  if (req.user!.role !== "provider") return res.status(403).json({ error: "Provider account required" });
  try {
    const rows = await db.select({
      status: bookingPromoReimbursementsTable.status,
      amount: sql<number>`coalesce(sum(${bookingPromoReimbursementsTable.amount}), 0)`,
    }).from(bookingPromoReimbursementsTable).where(eq(bookingPromoReimbursementsTable.providerId, req.user!.userId))
      .groupBy(bookingPromoReimbursementsTable.status);
    return res.json({ promoReimbursements: Object.fromEntries(rows.map(row => [row.status, Number(row.amount)])) });
  } catch (error) {
    logger.error({ err: error }, "provider promo reimbursements failed");
    return res.status(500).json({ error: "Failed to load promo reimbursements" });
  }
});

// SUBMIT a new commission payment
router.post("/", requireAuthAllowCommissionRecovery, async (req: AuthRequest, res) => {
  try {
    if (req.user!.role !== "provider") {
      return res.status(403).json({ error: "Only providers can submit commission payments" });
    }
    const providerId = req.user!.userId;
    const amount = boundedWholeAmount(req.body?.amount, { min: 1, max: 2_147_483_647 });
    const accountId = parsePlainText(req.body?.accountId, { min: 1, max: 120 });
    const reference = parsePlainText(req.body?.reference, { min: 1, max: 120 });
    const screenshotUrl = normalizeStoredObjectPath(req.body?.screenshotUrl);
    const note = parsePlainText(req.body?.note ?? "", { min: 0, max: 500, multiline: true });
    const clientRequestId = parsePlainText(req.body?.clientRequestId, { min: 1, max: 120 });

    if (amount === null) return res.status(400).json({ error: "Amount must be a positive whole number" });
    if (!clientRequestId || clientRequestId.length > 120) return res.status(400).json({ error: "A valid client request ID is required" });
    if (!accountId) return res.status(400).json({ error: "Payment account is required" });
    if (!reference || reference.length > 120) return res.status(400).json({ error: "Transaction reference is required" });
    if (!screenshotUrl) return res.status(400).json({ error: "Payment screenshot is required" });
    // Enforce both ownership and a completed clean malware scan before accepting evidence.
    if (!(await isCleanOwnedUploadObjectPath(screenshotUrl, providerId, ["private"], UPLOADED_IMAGE_TYPES))) return res.status(400).json({ error: "Payment screenshot must be uploaded through your private Athoo storage and pass security scanning before use" });
    if (note === null) return res.status(400).json({ error: "Note must be 500 characters or fewer" });

    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM users WHERE id = ${providerId} FOR UPDATE`);
      const existing = await tx.query.commissionPaymentsTable.findFirst({
        where: and(eq(commissionPaymentsTable.providerId, providerId), eq(commissionPaymentsTable.clientRequestId, clientRequestId)),
      });
      if (existing) {
        if (!sameFinancialRequest(existing, { amount, accountId, reference, screenshotUrl, note: note || null }, ["amount", "accountId", "reference", "screenshotUrl", "note"])) {
          return { error: "This request ID was already used for different commission payment details", conflict: true as const };
        }
        return { existing };
      }
      const [account] = await tx.select({ id: paymentAccountsTable.id })
        .from(paymentAccountsTable)
        .where(and(eq(paymentAccountsTable.id, accountId), eq(paymentAccountsTable.isActive, true)))
        .for("share");
      if (!account) return { error: "Selected payment account is not active" };
      const provider = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, providerId), columns: { name: true, pendingCommission: true } });
      if (!provider) throw new Error("PROVIDER_NOT_FOUND");
      const [reserved] = await tx.select({ total: sql<number>`COALESCE(SUM(${commissionPaymentsTable.amount}), 0)` })
        .from(commissionPaymentsTable)
        .where(and(eq(commissionPaymentsTable.providerId, providerId), eq(commissionPaymentsTable.status, "pending")));
      const available = Math.max(0, Number(provider.pendingCommission || 0) - Number(reserved?.total || 0));
      if (amount > available) return { error: `Amount exceeds commission available for submission (Rs. ${available})`, available };
      const paymentId = id();
      const [payment] = await tx.insert(commissionPaymentsTable).values({
        id: paymentId, providerId, amount, accountId, reference, screenshotUrl, note: note || null,
        clientRequestId, status: "pending",
      }).returning();
      return { payment, providerName: provider.name };
    });
    if ("error" in result) {
      if ("conflict" in result && result.conflict) return res.status(409).json({ error: result.error, code: "IDEMPOTENCY_CONFLICT" });
      return res.status(400).json({ error: result.error, availableToSubmit: result.available });
    }
    if (!("existing" in result)) {
      await createAdminNotification({
        title: "New commission payment",
        message: `${result.providerName} submitted a payment of Rs ${amount}`,
        type: "commission_payment",
        link: `/admin/payments/${result.payment.id}`,
      }).catch((error) => logger.warn({ err: error }, "Commission payment admin notification failed"));
    }
    return res.status("existing" in result ? 200 : 201).json({ payment: "existing" in result ? result.existing : result.payment, duplicate: "existing" in result });
  } catch (e: any) {
    if (isUniqueConflict(e)) return res.status(409).json({ error: "This transaction reference or request has already been submitted" });
    logger.error({ err: e }, "payments.submit error");
    return res.status(500).json({ error: "Failed to submit payment" });
  }
});

// ADMIN sub-router
const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

// Read-only aggregate consistency check. Deliberately bounded to a 31-day
// creation window and does not expose account numbers or raw references.
adminRouter.get("/reconciliation", requirePermission("finance.read"), async (req, res) => {
  const window = parseReconciliationWindow(req.query.from, req.query.to);
  if (!window) return res.status(400).json({ error: "Choose a valid date range of up to 31 days (YYYY-MM-DD)" });
  try {
    const report = await reconcileFinanceLedgerReport(window);
    res.setHeader("Cache-Control", "no-store");
    return res.json({ window, scope: "source-created-at", ledgerScope: "ledger-occurred-at", ...report });
  } catch (error) {
    logger.error({ err: error }, "finance reconciliation failed");
    return res.status(503).json({ error: "Reconciliation is temporarily unavailable. Try a shorter date range." });
  }
});

// Payment accounts CRUD
adminRouter.get("/accounts", requirePermission("finance.read"), async (_req, res) => {
  const rows = await db
    .select()
    .from(paymentAccountsTable)
    .orderBy(asc(paymentAccountsTable.sortOrder), asc(paymentAccountsTable.label));
  return res.json({ accounts: rows });
});

adminRouter.post("/accounts", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  try {
    const { qrCodeUrl, isActive, sortOrder } = req.body ?? {};
    const parsed = paymentAccountTextFields(req.body ?? {}, true);
    if (!parsed.values) return res.status(400).json({ error: `Invalid payment account field: ${parsed.invalid}. Enter text without links.` });
    const normalizedQrCodeUrl = normalizeStoredObjectPath(qrCodeUrl);
    if (normalizedQrCodeUrl && !(await isCleanOwnedUploadObjectPath(normalizedQrCodeUrl, req.user!.userId, ["shared"], UPLOADED_IMAGE_TYPES))) {
      return res.status(400).json({ error: "QR code must be uploaded through the admin Athoo storage uploader" });
    }
    if ((isActive !== undefined && typeof isActive !== "boolean") || (sortOrder !== undefined && !validSortOrder(sortOrder))) return res.status(400).json({ error: "Invalid account active status or sort order" });
    const newId = id();
    const row = await createPaymentAccount({
      id: newId,
      ...parsed.values,
      label: parsed.values.label!,
      accountTitle: parsed.values.accountTitle!,
      accountNumber: parsed.values.accountNumber!,
      qrCodeUrl: normalizedQrCodeUrl || null,
      isActive: isActive !== false,
      sortOrder: sortOrder ?? 0,
    }, await financeAdmin(req));
    return res.status(201).json({ account: row });
  } catch (e) {
    logger.error({ err: e }, "payments.account.create error");
    return res.status(500).json({ error: "Failed to create account" });
  }
});

adminRouter.patch("/accounts/:id", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  try {
    const acct = await db.query.paymentAccountsTable.findFirst({
      where: eq(paymentAccountsTable.id, req.params.id),
    });
    if (!acct) return res.status(404).json({ error: "Account not found" });
    const { qrCodeUrl, isActive, sortOrder } = req.body ?? {};
    const parsed = paymentAccountTextFields(req.body ?? {}, false);
    if (!parsed.values) return res.status(400).json({ error: `Invalid payment account field: ${parsed.invalid}. Enter text without links.` });
    const patch: Record<string, unknown> = { ...parsed.values };
    if (qrCodeUrl === null || qrCodeUrl === "") patch.qrCodeUrl = null;
    if (typeof qrCodeUrl === "string" && qrCodeUrl.trim()) {
      const normalizedQrCodeUrl = normalizeStoredObjectPath(qrCodeUrl);
      if (normalizedQrCodeUrl !== acct.qrCodeUrl) {
        if (!(await isCleanOwnedUploadObjectPath(normalizedQrCodeUrl, req.user!.userId, ["shared"], UPLOADED_IMAGE_TYPES))) {
          return res.status(400).json({ error: "Upload a verified image for the payment QR code." });
        }
        patch.qrCodeUrl = normalizedQrCodeUrl;
      }
    }
    if ((isActive !== undefined && typeof isActive !== "boolean") || (sortOrder !== undefined && !validSortOrder(sortOrder))) return res.status(400).json({ error: "Invalid account active status or sort order" });
    if (typeof isActive === "boolean") patch.isActive = isActive;
    if (sortOrder !== undefined) patch.sortOrder = sortOrder;
    const row = await updatePaymentAccount(acct.id, patch, await financeAdmin(req));
    return res.json({ account: row });
  } catch (e) {
    if (e instanceof PaymentAccountError) return res.status(e.status).json({ error: e.message });
    logger.error({ err: e }, "payments.account.update error");
    return res.status(500).json({ error: "Failed to update account" });
  }
});

adminRouter.delete("/accounts/:id", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  try {
    const accountId = String(req.params.id);
    return res.json(await removePaymentAccount(accountId, await financeAdmin(req)));

  } catch (error) {
    if (error instanceof PaymentAccountError) return res.status(error.status).json({ error: error.message });
    logger.error({ err: error }, "payments.account.delete error");
    return res.status(500).json({ error: "Failed to remove account" });
  }
});

// Commission payments â€” list/approve/reject
adminRouter.get("/commission", requirePermission("finance.read"), async (req, res) => {
  const status = String(req.query.status ?? "");
  const where = status ? eq(commissionPaymentsTable.status, status) : undefined;
  const rows = await db
    .select({
      id: commissionPaymentsTable.id,
      providerId: commissionPaymentsTable.providerId,
      providerName: usersTable.name,
      providerPhone: usersTable.phone,
      amount: commissionPaymentsTable.amount,
      accountId: commissionPaymentsTable.accountId,
      reference: commissionPaymentsTable.reference,
      screenshotUrl: commissionPaymentsTable.screenshotUrl,
      note: commissionPaymentsTable.note,
      status: commissionPaymentsTable.status,
      reviewedAt: commissionPaymentsTable.reviewedAt,
      rejectionNote: commissionPaymentsTable.rejectionNote,
      createdAt: commissionPaymentsTable.createdAt,
    })
    .from(commissionPaymentsTable)
    .leftJoin(usersTable, eq(commissionPaymentsTable.providerId, usersTable.id))
    .where(where as any)
    .orderBy(desc(commissionPaymentsTable.createdAt))
    .limit(200);
  return res.json({ payments: rows });
});

adminRouter.post("/commission/:id/approve", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  try {
    const pay = await db.query.commissionPaymentsTable.findFirst({
      where: eq(commissionPaymentsTable.id, req.params.id),
    });
    if (!pay) return res.status(404).json({ error: "Payment not found" });
    if (!canReviewCommissionPayment(pay.status, "approved")) return res.status(409).json({ error: `Payment is already ${pay.status}` });

    const provider = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, pay.providerId),
    });
    if (!provider) return res.status(404).json({ error: "Provider not found" });

    const settings = await getPlatformSettings({ fresh: true });

    const adminUser = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    const shouldUnblock = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM users WHERE id = ${provider.id} FOR UPDATE`);
      const lockedProvider = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, provider.id) });
      if (!lockedProvider) throw new Error("PROVIDER_NOT_FOUND");
      const lockedPending = lockedProvider.pendingCommission ?? 0;
      if (pay.amount > lockedPending) throw new Error("COMMISSION_PAYMENT_EXCEEDS_BALANCE");
      const lockedNewPending = lockedPending - pay.amount;
      const commissionLimit = providerCommissionLimit(lockedProvider, settings);
      const lockedShouldUnblock = commissionBlockCleared(lockedProvider, lockedNewPending);
      const changed = await tx
        .update(commissionPaymentsTable)
        .set({
          status: "approved",
          reviewedBy: req.user!.userId,
          reviewedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(commissionPaymentsTable.id, pay.id), eq(commissionPaymentsTable.status, "pending")))
        .returning({ id: commissionPaymentsTable.id });
      if (changed.length !== 1) throw new Error("COMMISSION_PAYMENT_CONFLICT");
      await tx
        .update(usersTable)
        .set({
          pendingCommission: lockedNewPending,
          commissionThresholdMask: lockedProvider.commissionThresholdMask & commissionThresholdMask(lockedNewPending, commissionLimit),
          isBlocked: lockedShouldUnblock ? false : lockedProvider.isBlocked,
          blockedReason: lockedShouldUnblock ? null : lockedProvider.blockedReason,
          lastCommissionPaymentAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(usersTable.id, provider.id));
      await tx.insert(auditLogTable).values({
        id: id(),
        adminId: req.user!.userId,
        adminName: adminUser?.name ?? "Admin",
        action: "payment.approve",
        target: "commission_payment",
        targetId: pay.id,
        details: { providerId: provider.id, amount: pay.amount },
        ip: req.ip ?? null,
      });
      await recordFinanceLedgerEntry(tx, {
        id: id(), entryType: "commission_received", referenceType: "commission_payment", referenceId: pay.id,
        providerId: provider.id, amount: pay.amount, paymentReference: pay.reference,
        note: pay.note, createdBy: req.user!.userId, occurredAt: new Date(),
      });
      return lockedShouldUnblock;
    });
    // Notify provider in real-time (DB insert + WS emit + push notification)
    await notifyUser({
      userId: provider.id,
      title: "Payment approved âœ…",
      body: `Your commission payment of Rs ${pay.amount} has been approved.${shouldUnblock ? " Your account has been unblocked." : ""}`,
      type: "commission_payment",
      link: "/provider/pay-commission",
      data: { paymentId: pay.id },
    
      email: { category: "transactional" },
    }).catch((error) => logger.warn({ err: error }, "Commission approval notification failed"));
    return res.json({ success: true });
  } catch (e) {
    if (e instanceof FinanceLedgerConflictError) return res.status(409).json({ error: e.message, code: "LEDGER_RECONCILIATION_REQUIRED" });
    if (e instanceof Error && e.message === "COMMISSION_PAYMENT_CONFLICT") {
      return res.status(409).json({ error: "Payment was processed by another request" });
    }
    if (e instanceof Error && e.message === "COMMISSION_PAYMENT_EXCEEDS_BALANCE") {
      return res.status(409).json({ error: "This payment exceeds the remaining commission balance. Reconcile it before approval." });
    }
    logger.error({ err: e }, "payments.approve error");
    return res.status(500).json({ error: "Failed to approve payment" });
  }
});

adminRouter.post("/commission/:id/reject", requirePermission("finance.write"), async (req: AuthRequest, res) => {
  try {
    const reason = parsePlainText(req.body?.reason, { min: 3, max: 500, multiline: true });
    if (!reason) return res.status(400).json({ error: "A rejection reason of 3–500 characters is required" });
    const pay = await db.query.commissionPaymentsTable.findFirst({
      where: eq(commissionPaymentsTable.id, req.params.id),
    });
    if (!pay) return res.status(404).json({ error: "Payment not found" });
    if (!canReviewCommissionPayment(pay.status, "rejected")) return res.status(409).json({ error: `Payment is already ${pay.status}` });
    const actor = await financeAdmin(req);
    const changed = await db.transaction(async (tx) => {
      const rows = await tx.update(commissionPaymentsTable)
        .set({ status: "rejected", rejectionNote: reason, reviewedBy: actor.id, reviewedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(commissionPaymentsTable.id, pay.id), eq(commissionPaymentsTable.status, "pending")))
        .returning({ id: commissionPaymentsTable.id });
      if (rows.length !== 1) return false;
      await tx.insert(auditLogTable).values({
        id: id(), adminId: actor.id, adminName: actor.name,
        action: "payment.reject", target: "commission_payment", targetId: pay.id,
        details: { reason }, ip: actor.ip,
      });
      return true;
    });
    if (!changed) return res.status(409).json({ error: "Payment was processed by another request" });
    // Notify provider in real-time (DB insert + WS emit + push notification)
    await notifyUser({
      userId: pay.providerId,
      title: "Payment rejected âŒ",
      body: reason || "Your commission payment was rejected. Please contact support.",
      type: "commission_payment",
      link: "/provider/pay-commission",
      data: { paymentId: pay.id },
    
      email: { category: "transactional" },
    }).catch((error) => logger.warn({ err: error }, "Commission rejection notification failed"));
    return res.json({ success: true });
  } catch (e) {
    logger.error({ err: e }, "payments.reject error");
    return res.status(500).json({ error: "Failed to reject payment" });
  }
});

export { adminRouter as paymentsAdminRouter };
export default router;
