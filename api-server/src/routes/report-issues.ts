import { Router, type Response } from "express";
import { db } from "@workspace/db";
import { bookingsTable, reportIssuesTable, usersTable } from "@workspace/db/schema";
import { and, eq, desc, or } from "drizzle-orm";
import { requireAuth, requireAdmin, requirePermission, type AuthRequest } from "../middlewares/auth";
import { logger } from "../lib/logger";
import { createAdminNotification } from "../lib/adminNotifications";
import { parseReportIssue, parseReportReview, bookingReportCounterpart, isReportStatus } from "../lib/reportIssueValidation";
import crypto from "crypto";

function generateId(): string { return crypto.randomUUID(); }

const userRouter = Router();
const adminRouter = Router();

// POST /report-issues — authenticated user reports an issue
userRouter.post("/", requireAuth, async (req: AuthRequest, res: Response) => {
  const input = parseReportIssue(req.body);
  if (!input) return res.status(400).json({ error: "Enter a valid category and description (up to 4,000 characters)." });
  const { bookingId, reportedId, reportedName, category, description } = input;

  try {
    const reporterId = req.user!.userId;
    let resolvedReportedId: string | null = null;
    let resolvedReportedName: string | null = reportedName?.trim() || null;
    let resolvedReportedPublicId: string | null = null;
    if (bookingId) {
      const booking = await db.query.bookingsTable.findFirst({
        where: and(eq(bookingsTable.id, bookingId), or(eq(bookingsTable.customerId, reporterId), eq(bookingsTable.providerId, reporterId))),
        columns: { customerId: true, providerId: true },
      });
      if (!booking) return res.status(404).json({ error: "Booking not found." });
      const counterpart = bookingReportCounterpart(booking, reporterId);
      if (!counterpart) return res.status(404).json({ error: "Booking not found." });
      if (reportedId && reportedId !== counterpart) {
        return res.status(400).json({ error: "Select a participant from this booking." });
      }
      const reportedUser = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, counterpart),
        columns: { id: true, name: true, publicId: true },
      });
      resolvedReportedId = reportedUser?.id ?? null;
      resolvedReportedName = reportedUser?.name || null;
      resolvedReportedPublicId = reportedUser?.publicId ?? null;
    } else if (reportedId) {
      return res.status(400).json({ error: "Select a booking before reporting a participant." });
    }
    const report = {
      id: generateId(),
      bookingId: bookingId || null,
      reporterId,
      reporterName: (req.user as any).name || "Unknown",
      reporterRole: req.user!.role,
      reportedId: resolvedReportedId,
      reportedName: resolvedReportedName,
      category: category.trim(),
      description: description.trim(),
      status: "open",
    };
    await db.insert(reportIssuesTable).values(report);
    try {
      await createAdminNotification({
        title: `New reported issue (${report.category})`,
        message: `${report.reporterName} [ID ${report.reporterId}]${resolvedReportedName ? ` reported ${resolvedReportedName}${resolvedReportedPublicId ? ` [${resolvedReportedPublicId}]` : ` [ID ${resolvedReportedId}]`}` : ""}`,
        type: "support",
        link: `/reported-issues?focus=${encodeURIComponent(report.id)}`,
      });
    } catch (adminNotificationError) {
      logger.error({ err: adminNotificationError }, "report issue admin notification error");
    }
    return res.status(201).json({ report });
  } catch (e) {
    logger.error({ err: e }, "report-issues create error");
    return res.status(500).json({ error: "Failed to submit report" });
  }
});

// GET /report-issues/mine — user's own reports
userRouter.get("/mine", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const reports = await db
      .select()
      .from(reportIssuesTable)
      .where(eq(reportIssuesTable.reporterId, req.user!.userId))
      .orderBy(desc(reportIssuesTable.createdAt));
    return res.json({ reports });
  } catch {
    return res.status(500).json({ error: "Failed to load reports" });
  }
});

// Admin routes
adminRouter.use(requireAuth, requireAdmin);

adminRouter.get("/", requirePermission("support.read"), async (req, res: Response) => {
  try {
    const filter = req.query.status;
    if (filter !== undefined && !isReportStatus(filter)) return res.status(400).json({ error: "Select a valid report status." });
    const where = filter ? eq(reportIssuesTable.status, filter) : undefined;
    const reports = await db
      .select()
      .from(reportIssuesTable)
      .where(where)
      .orderBy(desc(reportIssuesTable.createdAt));
    return res.json({ reports });
  } catch {
    return res.status(500).json({ error: "Failed to load reports" });
  }
});

adminRouter.patch("/:id", requirePermission("support.write"), async (req: AuthRequest, res: Response) => {
  const input = parseReportReview(req.body);
  if (!input) return res.status(400).json({ error: "Select a valid status and enter a note of up to 4,000 characters." });
  const { status, adminNote } = input;

  try {
    const now = new Date();
    const closed = status === "resolved" || status === "dismissed";
    const [report] = await db.update(reportIssuesTable).set({
      updatedAt: now,
      ...(status !== undefined ? { status, resolvedBy: closed ? req.user!.userId : null, resolvedAt: closed ? now : null } : {}),
      ...(adminNote !== undefined ? { adminNote: adminNote?.trim() || null } : {}),
    }).where(eq(reportIssuesTable.id, req.params.id as string)).returning();
    if (!report) return res.status(404).json({ error: "Report not found." });
    return res.json({ report });
  } catch {
    return res.status(500).json({ error: "Failed to update report" });
  }
});

export { userRouter as reportIssuesRouter, adminRouter as reportIssuesAdminRouter };
export default userRouter;
