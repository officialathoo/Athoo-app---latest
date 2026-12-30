import { logger } from "../lib/logger";
import { Router, type Response } from "express";
import { db } from "@workspace/db";
import { bookingsTable, supportTicketsTable, ticketNotesTable, usersTable } from "@workspace/db/schema";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { requireAuth, type AuthRequest } from "../middlewares/auth";
import { hasAdminPermission } from "../lib/adminPermissions";
import { validateCleanOwnedUploadObjectPaths } from "../lib/verifiedUploads";
// validateOwnedUploadObjectPaths is intentionally superseded by the clean-scan-aware validator above.
import { persistAdminNotification, publishAdminNotification } from "../lib/adminNotifications";
import { parseSupportSubmission, sameSupportIntake, supportRequestIdentity } from "../lib/supportValidation";
import { postgresFailure } from "../lib/emailClaimLock";

const router = Router();

const publicTicketColumns = {
  id: supportTicketsTable.id,
  userId: supportTicketsTable.userId,
  userName: supportTicketsTable.userName,
  userPhone: supportTicketsTable.userPhone,
  userRole: supportTicketsTable.userRole,
  subject: supportTicketsTable.subject,
  message: supportTicketsTable.message,
  bookingId: supportTicketsTable.bookingId,
  mediaUrls: supportTicketsTable.mediaUrls,
  status: supportTicketsTable.status,
  priority: supportTicketsTable.priority,
  resolutionNote: supportTicketsTable.resolutionNote,
  resolvedAt: supportTicketsTable.resolvedAt,
  createdAt: supportTicketsTable.createdAt,
  updatedAt: supportTicketsTable.updatedAt,
};

router.post("/", requireAuth, async (req: AuthRequest, res: Response) => {
  const input = parseSupportSubmission(req.body);
  if (!input) return res.status(400).json({ error: "Enter a valid subject (3–120 characters), message (20–4,000 characters), priority and media references." });
  try {
    const userId = req.user!.userId;
    const { subject, message, bookingId, priority, clientRequestId } = input;
    const mediaValidation = await validateCleanOwnedUploadObjectPaths(input.mediaUrls, userId, { maxItems: 5 });
    if (!mediaValidation.ok) return res.status(400).json({ error: mediaValidation.error });

    const [user, booking] = await Promise.all([
      db.query.usersTable.findFirst({ where: eq(usersTable.id, userId), columns: { id: true, name: true, phone: true, role: true, publicId: true } }),
      bookingId
        ? db.query.bookingsTable.findFirst({
            where: and(eq(bookingsTable.id, bookingId), or(eq(bookingsTable.customerId, userId), eq(bookingsTable.providerId, userId))),
            columns: { id: true },
          })
        : Promise.resolve(null),
    ]);

    if (!user) return res.status(404).json({ error: "User not found" });
    if (bookingId && !booking) return res.status(400).json({ error: "The selected booking is not available for this account" });

    const ticket = {
      id: supportRequestIdentity("support-ticket", userId, clientRequestId),
      userId, userName: String(user.name || "User").trim() || "User",
      userPhone: String(user.phone || "N/A").trim() || "N/A",
      userRole: user.role, subject, message, bookingId, mediaUrls: mediaValidation.paths,
      status: "open", priority,
    };
    const result = await db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
      const [created] = await tx.insert(supportTicketsTable).values(ticket)
        .onConflictDoNothing({ target: supportTicketsTable.id }).returning(publicTicketColumns);
      if (!created) {
        const [existing] = await tx.select(publicTicketColumns).from(supportTicketsTable)
          .where(and(eq(supportTicketsTable.id, ticket.id), eq(supportTicketsTable.userId, userId))).limit(1);
        if (!existing || !sameSupportIntake(existing, ticket)) {
          return { status: 409, body: { error: "This request was already submitted. Review your support ticket history before retrying.", code: "IDEMPOTENCY_CONFLICT" } } as const;
        }
        return { status: 200, body: { ticket: existing, duplicate: true } } as const;
      }
      const notification = await persistAdminNotification(tx, {
        title: `New support ticket: ${ticket.subject}`,
        message: `${ticket.userName}${user.publicId ? ` [${user.publicId}]` : ` [ID ${ticket.userId}]`} (${ticket.userRole}) submitted a support request.`,
        type: "support", link: `/admin/support/${ticket.id}`,
      }, `support-ticket:${ticket.id}`);
      return { status: 201, body: { ticket: created }, notification } as const;
    });
    if ("notification" in result) publishAdminNotification(result.notification);
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (["55P03", "40P01"].includes(postgresFailure(e).code)) return res.status(503).set("Retry-After", "2").json({ error: "Support is busy. Try again with the same request.", code: "SUPPORT_BUSY" });
    logger.error({ err: e }, "support ticket create error");
    return res.status(500).json({ error: "Failed to submit support ticket" });
  }
});

router.get("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const tickets = await db
      .select(publicTicketColumns)
      .from(supportTicketsTable)
      .where(eq(supportTicketsTable.userId, userId))
      .orderBy(desc(supportTicketsTable.createdAt))
      .limit(50);
    res.json({ tickets });
  } catch (e) {
    res.status(500).json({ error: "Failed to load tickets" });
  }
});

router.get("/my", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const tickets = await db
      .select(publicTicketColumns)
      .from(supportTicketsTable)
      .where(eq(supportTicketsTable.userId, userId))
      .orderBy(desc(supportTicketsTable.createdAt))
      .limit(50);
    res.json({ tickets });
  } catch (e) {
    res.status(500).json({ error: "Failed to load tickets" });
  }
});

router.get("/:id", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const ticketId = String(req.params.id);
    const admin = req.user!.role === "admin";
    if (admin && !hasAdminPermission(req.user!, "complaints.read")) {
      return void res.status(403).json({ error: "Permission required: complaints.read" });
    }

    const [ticket] = admin
      ? await db.select().from(supportTicketsTable).where(eq(supportTicketsTable.id, ticketId)).limit(1)
      : await db.select(publicTicketColumns).from(supportTicketsTable).where(eq(supportTicketsTable.id, ticketId)).limit(1);
    if (!ticket) return void res.status(404).json({ error: "Ticket not found" });
    if (!admin && ticket.userId !== userId) return void res.status(403).json({ error: "Access denied" });

    const notes = await db
      .select({ id: ticketNotesTable.id, ticketId: ticketNotesTable.ticketId, adminName: ticketNotesTable.adminName, note: ticketNotesTable.note, isInternal: ticketNotesTable.isInternal, createdAt: ticketNotesTable.createdAt })
      .from(ticketNotesTable)
      .where(and(eq(ticketNotesTable.ticketId, ticketId), eq(ticketNotesTable.isInternal, false)))
      .orderBy(ticketNotesTable.createdAt);

    res.json({ ticket, replies: notes });
  } catch (e) {
    logger.error({ err: e }, "support ticket get error");
    res.status(500).json({ error: "Failed to load ticket" });
  }
});

export default router;
