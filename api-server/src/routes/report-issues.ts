import { Router, type Response } from "express";
import { db } from "@workspace/db";
import { bookingsTable, reportIssuesTable, usersTable } from "@workspace/db/schema";
import { and, eq, desc, or, sql } from "drizzle-orm";
import { requireAuth, requireAdmin, requirePermission, type AuthRequest } from "../middlewares/auth";
import { logger } from "../lib/logger";
import { persistAdminNotification, publishAdminNotification } from "../lib/adminNotifications";
import { persistAdminAction } from "../lib/adminAudit";
import { parseClientRequestId, supportRequestIdentity } from "../lib/supportValidation";
import { postgresFailure } from "../lib/emailClaimLock";
import { parseReportIssue, parseReportReview, bookingReportCounterpart, isReportStatus } from "../lib/reportIssueValidation";

const userRouter = Router();
const adminRouter = Router();
const publicReportColumns = {
  id: reportIssuesTable.id, bookingId: reportIssuesTable.bookingId, reporterId: reportIssuesTable.reporterId,
  reporterName: reportIssuesTable.reporterName, reporterRole: reportIssuesTable.reporterRole, reportedId: reportIssuesTable.reportedId,
  reportedName: reportIssuesTable.reportedName, category: reportIssuesTable.category, description: reportIssuesTable.description,
  status: reportIssuesTable.status, resolvedAt: reportIssuesTable.resolvedAt, createdAt: reportIssuesTable.createdAt, updatedAt: reportIssuesTable.updatedAt,
};
function busy(error: unknown, res: Response) {
  if (!["55P03", "40P01"].includes(postgresFailure(error).code)) return false;
  res.status(503).set("Retry-After", "2").json({ error: "Reports are busy. Please try again.", code: "SUPPORT_BUSY" });
  return true;
}

// POST /report-issues — authenticated user reports an issue
userRouter.post("/", requireAuth, async (req: AuthRequest, res: Response) => {
  const input = parseReportIssue(req.body);
  const clientRequestId = parseClientRequestId(req.body?.clientRequestId);
  if (!input || clientRequestId === null) return res.status(400).json({ error: "Enter a valid category and description (up to 4,000 characters)." });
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
    const reporter = await db.query.usersTable.findFirst({ where: eq(usersTable.id, reporterId), columns: { name: true, role: true } });
    if (!reporter) return res.status(404).json({ error: "User not found." });
    const report = {
      id: supportRequestIdentity("report-issue", reporterId, clientRequestId),
      bookingId: bookingId || null,
      reporterId,
      reporterName: reporter.name || "Unknown",
      reporterRole: reporter.role,
      reportedId: resolvedReportedId,
      reportedName: resolvedReportedName,
      category: category.trim(),
      description: description.trim(),
      status: "open",
    };
    const result = await db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
      const [created] = await tx.insert(reportIssuesTable).values(report).onConflictDoNothing({ target: reportIssuesTable.id }).returning(publicReportColumns);
      if (!created) {
        const [existing] = await tx.select(publicReportColumns).from(reportIssuesTable)
          .where(and(eq(reportIssuesTable.id, report.id), eq(reportIssuesTable.reporterId, reporterId))).limit(1);
        if (!existing || existing.bookingId !== report.bookingId || existing.reportedId !== report.reportedId ||
            (!bookingId && existing.reportedName !== report.reportedName) || existing.category !== report.category || existing.description !== report.description) {
          return { status: 409, body: { error: "This request was already submitted with different details.", code: "IDEMPOTENCY_CONFLICT" } } as const;
        }
        return { status: 200, body: { report: existing, duplicate: true } } as const;
      }
      const notification = await persistAdminNotification(tx, {
        title: `New reported issue (${report.category})`,
        message: `${report.reporterName} [ID ${report.reporterId}]${resolvedReportedName ? ` reported ${resolvedReportedName}${resolvedReportedPublicId ? ` [${resolvedReportedPublicId}]` : ` [ID ${resolvedReportedId}]`}` : ""}`,
        type: "support", link: `/reported-issues?focus=${encodeURIComponent(report.id)}`,
      }, `reported-issue:${report.id}`);
      return { status: 201, body: { report: created }, notification } as const;
    });
    if ("notification" in result) publishAdminNotification(result.notification);
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (busy(e, res)) return;
    logger.error({ err: e }, "report-issues create error");
    return res.status(500).json({ error: "Failed to submit report" });
  }
});

// GET /report-issues/mine — user's own reports
userRouter.get("/mine", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const reports = await db
      .select(publicReportColumns)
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
    const report = await db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
      const [existing] = await tx.select().from(reportIssuesTable).where(eq(reportIssuesTable.id, req.params.id as string)).for("update");
      if (!existing) return null;
      const now = new Date();
      const update: Partial<typeof reportIssuesTable.$inferInsert> = {};
      if (status !== undefined && status !== existing.status) {
        const closed = status === "resolved" || status === "dismissed";
        Object.assign(update, { status, resolvedBy: closed ? req.user!.userId : null, resolvedAt: closed ? now : null });
      }
      if (adminNote !== undefined && adminNote !== existing.adminNote) update.adminNote = adminNote;
      const fields = Object.keys(update);
      if (!fields.length) return existing;
      const [changed] = await tx.update(reportIssuesTable).set({ ...update, updatedAt: now })
        .where(eq(reportIssuesTable.id, req.params.id as string)).returning();
      await persistAdminAction(tx, req, "reported_issue_reviewed", "reported_issue", changed.id, { fields, ...(update.status ? { status: update.status } : {}) });
      return changed;
    });
    if (!report) return res.status(404).json({ error: "Report not found." });
    return res.json({ report });
  } catch (error) {
    if (busy(error, res)) return;
    logger.error({ err: error }, "report-issues update error");
    return res.status(500).json({ error: "Failed to update report" });
  }
});

export { userRouter as reportIssuesRouter, adminRouter as reportIssuesAdminRouter };
export default userRouter;
