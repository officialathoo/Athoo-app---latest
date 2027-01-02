import { persistAdminNotification, publishAdminNotification } from "../lib/adminNotifications";
import { FinanceLedgerConflictError, recordFinanceLedgerEntry, isUniqueConflict } from "../lib/financeLedger";
import { parsePlainText } from "../lib/contentSecurity";
import { sameFinancialRequest } from "../domain/financialRequestIdentity";
import { boundedWholeAmount } from "../domain/bookingAmounts";
import { bookingPromoReimbursementsTable } from "@workspace/db/schema";
import crypto from "crypto";
import { logger } from "../lib/logger";
import { Router, type Response } from "express";
import { db } from "@workspace/db";
import { withdrawalRequestsTable, usersTable, bookingsTable, auditLogTable } from "@workspace/db/schema";
import { and, eq, desc, ilike, inArray, or, sql } from "drizzle-orm";
import { requireAuth, requireAdmin, requirePermission, type AuthRequest } from "../middlewares/auth";
import { emitToUser, emitToRole } from "../lib/eventBus";
import { notifyUser } from "../lib/notifications";
import { canTransitionWithdrawal, validateWithdrawalPaymentReference } from "../domain/financialPolicy";

const router = Router();

router.get("/me", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const rows = await db
      .select()
      .from(withdrawalRequestsTable)
      .where(eq(withdrawalRequestsTable.providerId, userId))
      .orderBy(desc(withdrawalRequestsTable.createdAt));
    res.json({ withdrawals: rows });
  } catch (e) {
    logger.error({ err: e }, "withdrawals list error");
    res.status(500).json({ error: "Failed to load withdrawals" });
  }
});

router.post("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (req.user!.role !== "provider") {
      res.status(403).json({ error: "Only providers can request withdrawals" });
      return;
    }
    const userId = req.user!.userId;
    const amount = boundedWholeAmount(req.body?.amount, { min: 500, max: 2_147_483_647 });
    const accountTitle = parsePlainText(req.body?.accountTitle, { min: 1, max: 120 });
    const accountNumber = parsePlainText(req.body?.accountNumber, { min: 1, max: 80 });
    const bankName = parsePlainText(req.body?.bankName ?? "", { min: 0, max: 120 });
    const iban = parsePlainText(req.body?.iban ?? "", { min: 0, max: 64 });
    const note = parsePlainText(req.body?.note ?? "", { min: 0, max: 500, multiline: true });
    const clientRequestId = parsePlainText(req.body?.clientRequestId, { min: 1, max: 120 });

    if (amount === null) {
      res.status(400).json({ error: "Enter a whole-rupee withdrawal amount of at least Rs. 500" });
      return;
    }
    if (!accountTitle || !accountNumber) {
      res.status(400).json({ error: "Account title and number are required" });
      return;
    }
    if (!clientRequestId || clientRequestId.length > 120) {
      res.status(400).json({ error: "A valid client request ID is required" });
      return;
    }
    if (bankName === null || iban === null || note === null) {
      res.status(400).json({ error: "Enter valid withdrawal details" });
      return;
    }

    const me = await db.query.usersTable.findFirst({ where: eq(usersTable.id, userId), columns: { id: true, isBlocked: true } });
    if (!me) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    if (me.isBlocked) {
      res.status(403).json({ error: "Blocked accounts cannot request withdrawals" });
      return;
    }

    // ─── Atomic balance check + insert ────────────────────────────────────
    // Wrapping the duplicate-pending check, the available-balance computation,
    // and the INSERT in a single transaction prevents a provider from firing
    // concurrent requests that each see the same balance and slip past the
    // "one pending request" guard before the other has been written.
    //
    // Promo reimbursements have their own settlement queue, so only the
    // remaining earnings contribute to the general withdrawal balance.
    // (Pending is subtracted as defense-in-depth — even if the duplicate-pending
    //  check is ever relaxed, balance arithmetic still holds.)
    const row = {
      id: crypto.randomUUID(),
      providerId: userId,
      amount,
      accountTitle,
      accountNumber,
      bankName: bankName || null,
      iban: iban || null,
      note: note || null,
      clientRequestId,
      status: "pending" as const,
    };

    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
      const existing = await tx.query.withdrawalRequestsTable.findFirst({
        where: and(eq(withdrawalRequestsTable.providerId, userId), eq(withdrawalRequestsTable.clientRequestId, clientRequestId)),
      });
      if (existing) {
        if (!sameFinancialRequest(existing, row, ["amount", "accountTitle", "accountNumber", "bankName", "iban", "note"])) {
          return { ok: false as const, code: 409, errorCode: "IDEMPOTENCY_CONFLICT", error: "This request ID was already used for different withdrawal details" };
        }
        return { ok: true as const, existing };
      }
      const pending = await tx.query.withdrawalRequestsTable.findFirst({
        where: and(
          eq(withdrawalRequestsTable.providerId, userId),
          eq(withdrawalRequestsTable.status, "pending"),
        ),
      });
      if (pending) return { ok: false as const, code: 409, error: "You already have a pending withdrawal request" };

      const [earnedRow] = await tx
        .select({ total: sql<number>`COALESCE(SUM(greatest(0, coalesce(${bookingsTable.providerAmount}, 0) - coalesce(${bookingPromoReimbursementsTable.amount}, 0))), 0)` })
        .from(bookingsTable)
        .leftJoin(bookingPromoReimbursementsTable, eq(bookingPromoReimbursementsTable.bookingId, bookingsTable.id))
        .where(
          and(
            eq(bookingsTable.providerId, userId),
            eq(bookingsTable.status, "completed"),
            eq(bookingsTable.paymentStatus, "received"),
          ),
        );
      const [paidOutRow] = await tx
        .select({ total: sql<number>`COALESCE(SUM(${withdrawalRequestsTable.amount}), 0)` })
        .from(withdrawalRequestsTable)
        .where(
          and(
            eq(withdrawalRequestsTable.providerId, userId),
            inArray(withdrawalRequestsTable.status, ["pending", "approved", "paid"]),
          ),
        );
      const earned = Number(earnedRow?.total ?? 0);
      const paidOut = Number(paidOutRow?.total ?? 0);
      const available = Math.max(0, earned - paidOut);
      if (row.amount > available) {
        return {
          ok: false as const,
          code: 400,
          error: `Withdrawal amount exceeds your available balance of Rs. ${available}.`,
          availableBalance: available,
        };
      }

      await tx.insert(withdrawalRequestsTable).values(row);
      const adminNotice = await persistAdminNotification(tx, { title: "New withdrawal request", message: "A provider submitted a withdrawal request for review.", type: "withdrawal", link: `/admin/withdrawals/${row.id}` }, `withdrawal:${row.id}`);
      return { ok: true as const, existing: null, adminNotice };
    });

    if (!result.ok) {
      const body: Record<string, unknown> = { error: result.error };
      if ("errorCode" in result) body.code = result.errorCode;
      if ("availableBalance" in result) body.availableBalance = result.availableBalance;
      res.status(result.code).json(body);
      return;
    }

    if (!result.existing) {
      publishAdminNotification("adminNotice" in result ? result.adminNotice : undefined);
    }

    res.status(result.existing ? 200 : 201).json({ withdrawal: result.existing || row, duplicate: Boolean(result.existing) });
  } catch (e) {
    logger.error({ err: e }, "withdrawal create error");
    res.status(500).json({ error: "Failed to create withdrawal request" });
  }
});

export const withdrawalsAdminRouter = Router();

withdrawalsAdminRouter.get("/", requireAuth, requireAdmin, requirePermission("finance.read"), async (req, res) => {
  try {
    const focus = String(req.query.focus || "").trim();
    const search = String(req.query.search || "").trim().slice(0, 120);
    const status = String(req.query.status || "all").trim();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;
    const conditions = [];

    if (focus) {
      conditions.push(eq(withdrawalRequestsTable.id, focus));
    } else {
      if (["pending", "approved", "rejected", "paid"].includes(status)) {
        conditions.push(eq(withdrawalRequestsTable.status, status as "pending" | "approved" | "rejected" | "paid"));
      }
      if (search) {
        const like = `%${search}%`;
        conditions.push(or(
          ilike(usersTable.name, like),
          ilike(usersTable.phone, like),
          ilike(withdrawalRequestsTable.accountTitle, like),
          ilike(withdrawalRequestsTable.accountNumber, like),
          ilike(withdrawalRequestsTable.bankName, like),
          ilike(withdrawalRequestsTable.iban, like),
        ));
      }
    }

    const whereClause =
      conditions.length === 0
        ? undefined
        : conditions.length === 1
          ? conditions[0]
          : and(...conditions);

    const listQuery = db
      .select({
        w: withdrawalRequestsTable,
        provider: { id: usersTable.id, name: usersTable.name, phone: usersTable.phone },
      })
      .from(withdrawalRequestsTable)
      .innerJoin(usersTable, eq(usersTable.id, withdrawalRequestsTable.providerId))
      .$dynamic();
    if (whereClause) listQuery.where(whereClause);

    const totalQuery = db
      .select({ count: sql<number>`count(*)::int` })
      .from(withdrawalRequestsTable)
      .innerJoin(usersTable, eq(usersTable.id, withdrawalRequestsTable.providerId))
      .$dynamic();
    if (whereClause) totalQuery.where(whereClause);

    const [rows, totalRows, statsRows] = await Promise.all([
      listQuery
        .orderBy(desc(withdrawalRequestsTable.createdAt))
        .limit(focus ? 1 : limit)
        .offset(focus ? 0 : offset),
      totalQuery,
      db.select({
        pending: sql<number>`count(*) filter (where ${withdrawalRequestsTable.status} = 'pending')::int`,
        approved: sql<number>`count(*) filter (where ${withdrawalRequestsTable.status} = 'approved')::int`,
        totalPaid: sql<number>`coalesce(sum(${withdrawalRequestsTable.amount}) filter (where ${withdrawalRequestsTable.status} = 'paid'), 0)::int`,
      }).from(withdrawalRequestsTable),
    ]);

    const total = Number(totalRows[0]?.count || 0);
    const stats = statsRows[0] || { pending: 0, approved: 0, totalPaid: 0 };

    res.json({
      withdrawals: rows.map((r) => ({ ...r.w, provider: r.provider })),
      total,
      page,
      limit,
      stats: {
        pending: Number(stats.pending || 0),
        approved: Number(stats.approved || 0),
        totalPaid: Number(stats.totalPaid || 0),
      },
    });
  } catch (e) {
    logger.error({ err: e }, "admin withdrawals list error");
    res.status(500).json({ error: "Failed to load withdrawals" });
  }
});

withdrawalsAdminRouter.patch("/:id", requireAuth, requireAdmin, requirePermission("finance.write"), async (req: AuthRequest, res: Response) => {
  try {
    const id = String(req.params.id || "");
    const action = parsePlainText(req.body?.action, { min: 1, max: 20 })?.toLowerCase();
    const parsedNote = parsePlainText(req.body?.note ?? "", { max: 1000, multiline: true });
    const parsedReference = parsePlainText(req.body?.paymentReference ?? "", { max: 120 });
    if (!action || parsedNote === null || parsedReference === null) {
      res.status(400).json({ error: "Invalid withdrawal review details" });
      return;
    }
    const note = parsedNote || null;
    const reference = parsedReference || null;
    const adminId = req.user?.userId || "admin";

    const w = await db.query.withdrawalRequestsTable.findFirst({
      where: eq(withdrawalRequestsTable.id, id),
    });
    if (!w) {
      res.status(404).json({ error: "Withdrawal not found" });
      return;
    }

    let newStatus: "approved" | "rejected" | "paid" | null = null;
    if (action === "approve") newStatus = "approved";
    else if (action === "reject") newStatus = "rejected";
    else if (action === "paid") newStatus = "paid";
    else {
      res.status(400).json({ error: "action must be approve | reject | paid" });
      return;
    }

    if (newStatus === "rejected" && (!note || note.length < 3)) {
      res.status(400).json({ error: "A rejection reason is required" });
      return;
    }
    if (!canTransitionWithdrawal(w.status, newStatus)) {
      res.status(409).json({ error: `Withdrawal cannot move from ${w.status} to ${newStatus}` });
      return;
    }
    const referenceError = validateWithdrawalPaymentReference(newStatus, reference || w.paymentReference || null);
    if (referenceError) {
      res.status(400).json({ error: referenceError });
      return;
    }
    const adminUser = await db.query.usersTable.findFirst({ where: eq(usersTable.id, adminId) });
    const updated = await db.transaction(async (tx) => {
      const changed = await tx.update(withdrawalRequestsTable)
        .set({
          status: newStatus,
          reviewedBy: adminId,
          reviewedAt: new Date(),
          rejectionNote: newStatus === "rejected" ? note : null,
          paidAt: newStatus === "paid" ? new Date() : w.paidAt,
          paymentReference: reference || w.paymentReference,
          updatedAt: new Date(),
        })
        .where(and(eq(withdrawalRequestsTable.id, id), eq(withdrawalRequestsTable.status, w.status)))
        .returning({ id: withdrawalRequestsTable.id });
      if (changed.length !== 1) return false;
      await tx.insert(auditLogTable).values({
        id: crypto.randomUUID(), adminId, adminName: adminUser?.name ?? "Admin",
        action: `withdrawal.${newStatus}`, target: "withdrawal_request", targetId: id,
        details: { providerId: w.providerId, amount: w.amount, note, paymentReference: reference }, ip: req.ip ?? null,
      });
      if (newStatus === "paid") {
        await recordFinanceLedgerEntry(tx, {
          id: crypto.randomUUID(), entryType: "provider_withdrawal", referenceType: "withdrawal_request", referenceId: id,
          providerId: w.providerId, amount: w.amount, paymentReference: reference || w.paymentReference,
          note, createdBy: adminId, occurredAt: new Date(),
        });
      }
      return true;
    });
    if (!updated) {
      res.status(409).json({ error: "Withdrawal was processed by another request" });
      return;
    }

    notifyUser({
      userId: w.providerId,
      title: newStatus === "paid" ? "Withdrawal paid" : `Withdrawal ${newStatus}`,
      body: newStatus === "rejected"
        ? `Your Rs. ${w.amount} withdrawal was rejected${note ? `: ${note}` : ""}`
        : newStatus === "paid"
          ? `Your Rs. ${w.amount} withdrawal has been paid${reference ? ` (ref: ${reference})` : ""}`
          : `Your Rs. ${w.amount} withdrawal was approved and is being processed`,
      type: "system",
      data: { withdrawalId: id, status: newStatus },
    
      email: { category: "transactional" },
    }).catch(() => undefined);
    emitToUser(w.providerId, "notification:new", { withdrawalId: id, status: newStatus });

    res.json({ ok: true, status: newStatus });
  } catch (e) {
    if (e instanceof FinanceLedgerConflictError) { res.status(409).json({ error: e.message, code: "LEDGER_RECONCILIATION_REQUIRED" }); return; }
    if (isUniqueConflict(e)) { res.status(409).json({ error: "This withdrawal payment reference has already been used" }); return; }
    logger.error({ err: e }, "admin withdrawal patch error");
    res.status(500).json({ error: "Failed to update withdrawal" });
  }
});

export default router;

