import { parsePlainText } from "../lib/contentSecurity";
import crypto from "node:crypto";
import { logger } from "../lib/logger";
import { Router, type Response } from "express";
import { db } from "@workspace/db";
import { bookingsTable, supportTicketsTable, ticketNotesTable, usersTable } from "@workspace/db/schema";
import { and, desc, eq, or } from "drizzle-orm";
import { requireAuth, type AuthRequest } from "../middlewares/auth";
import { hasAdminPermission } from "../lib/adminPermissions";
import { validateCleanOwnedUploadObjectPaths } from "../lib/verifiedUploads";
// validateOwnedUploadObjectPaths is intentionally superseded by the clean-scan-aware validator above.
import { createAdminNotification } from "../lib/adminNotifications";

const router = Router();
const VALID_PRIORITIES = new Set(["low", "normal", "high", "urgent"]);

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

function generateId(): string {
  return crypto.randomUUID();
}

router.post("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const raw = (req.body || {}) as Record<string, unknown>;
    const subject = parsePlainText(raw.subject ?? raw.title, { min: 3, max: 120 });
    const message = parsePlainText(raw.message ?? raw.description ?? raw.body, { min: 20, max: 4000, multiline: true });
    const bookingId = parsePlainText(raw.bookingId ?? raw.relatedBookingId ?? "", { max: 120 });
    const requestedPriority = parsePlainText(raw.priority ?? "normal", { max: 10 })?.toLowerCase() ?? "";
    const priority = VALID_PRIORITIES.has(requestedPriority) ? requestedPriority : "normal";

    if (subject === null) {
      res.status(400).json({ error: "Subject must be 3-120 characters" });
      return;
    }
    if (message === null) {
      res.status(400).json({ error: "Message must be 20-4000 characters" });
      return;
    }

    if (bookingId === null) return void res.status(400).json({ error: "Invalid booking reference" });

    const mediaValidation = await validateCleanOwnedUploadObjectPaths(raw.mediaUrls, userId, { maxItems: 5 });
    if (!mediaValidation.ok) {
      res.status(400).json({ error: mediaValidation.error });
      return;
    }

    const [user, booking] = await Promise.all([
      db.query.usersTable.findFirst({ where: eq(usersTable.id, userId) }),
      bookingId
        ? db.query.bookingsTable.findFirst({
            where: and(
              eq(bookingsTable.id, bookingId),
              or(eq(bookingsTable.customerId, userId), eq(bookingsTable.providerId, userId)),
            ),
          })
        : Promise.resolve(null),
    ]);

    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    if (bookingId && !booking) {
      res.status(400).json({ error: "The selected booking is not available for this account" });
      return;
    }

    const ticket = {
      id: generateId(),
      userId,
      userName: String(user.name || "User").trim() || "User",
      userPhone: String(user.phone || "N/A").trim() || "N/A",
      userRole: String(user.role || "customer").trim() || "customer",
      subject,
      message,
      bookingId,
      mediaUrls: mediaValidation.paths,
      status: "open",
      priority,
    };

    await db.insert(supportTicketsTable).values(ticket);

    try {
      await createAdminNotification({
        title: `New support ticket: ${ticket.subject}`,
        message: `${ticket.userName}${user.publicId ? ` [${user.publicId}]` : ` [ID ${ticket.userId}]`} (${ticket.userRole}) submitted a support request.`,
        type: "support",
        link: `/admin/support/${ticket.id}`,
      });
    } catch (adminNotificationError) {
      logger.error({ err: adminNotificationError }, "support admin notification error");
    }

    res.status(201).json({ ticket });
  } catch (e) {
    logger.error({ err: e }, "support ticket create error");
    res.status(500).json({ error: "Failed to submit support ticket" });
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
      .select()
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
