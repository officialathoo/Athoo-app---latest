/**
 * Leads / Waitlist API
 *
 * Public:
 *   POST /api/leads          — Submit a lead (customer/provider/contact form)
 *
 * Admin (requireAdmin):
 *   GET  /api/admin/leads    — List with filters (type, status, search, date)
 *   GET  /api/admin/leads/:id
 *   PATCH /api/admin/leads/:id/status
 *   PATCH /api/admin/leads/:id/notes
 *   DELETE /api/admin/leads/:id
 *   GET  /api/admin/leads/export — CSV download
 *
 * Duplicate detection: if the same phone OR email is submitted within 30 days,
 * the new record is saved (for audit) but flagged as isDuplicate=true.
 * Admin notification is created for new non-duplicate leads.
 */

import { Router, type Response, type Request } from "express";
import { db } from "@workspace/db";
import { leadsTable } from "@workspace/db/schema";
import { and, count, desc, eq, gte, ilike, inArray, lt, or, sql } from "drizzle-orm";
import { requireAuth, requireAdmin, requirePermission, type AuthRequest } from "../middlewares/auth";
import { generateId } from "../lib/admin";
import { logger } from "../lib/logger";
import { sendEmail } from "../lib/email";
import { persistAdminNotification, publishAdminNotification } from "../lib/adminNotifications";
import { rateLimit } from "../lib/rateLimits";
import { postgresFailure } from "../lib/emailClaimLock";
import { parseLeadInput, parseLeadQuery, leadPhoneVariants, escapeLeadSearch, LEAD_STATUSES, isPlainBody } from "../domain/leadInput";
import { csvCell, escapeHtml, parsePlainText } from "../lib/contentSecurity";

const router = Router();
const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

// Use Express's configured trusted proxy boundary, not a client-supplied
// forwarded header. Shared Redis, when configured, uses the existing HMAC keys.
const leadLimiter = rateLimit("public-leads", {
  windowMs: 10 * 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: true,
  message: { error: "Too many submissions. Please wait a few minutes.", code: "RATE_LIMITED" },
});

router.post("/", leadLimiter, async (req: Request, res: Response) => {
  try {
    const input = parseLeadInput(req.body);
    if (!input) return void res.status(400).json({ error: "Please enter valid lead type, name, phone and contact details." });
    const { type, name, phone, email, message, service, city } = input;
    const result = await db.transaction(async (tx) => {
      // Acquire both identity locks in deterministic order, so two inquiries
      // sharing either phone or email cannot both be classified as new.
      await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
      const claimKeys = [JSON.stringify(["lead-phone", phone]), ...(email ? [JSON.stringify(["lead-email", email])] : [])].sort();
      for (const key of claimKeys) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const [existing] = await tx.select({ id: leadsTable.id }).from(leadsTable).where(and(
        gte(leadsTable.createdAt, thirtyDaysAgo),
        or(inArray(leadsTable.phone, leadPhoneVariants(phone)), email ? eq(leadsTable.email, email) : undefined),
      )).limit(1);
      const isDuplicate = Boolean(existing);
      const id = generateId();
      await tx.insert(leadsTable).values({ id, ...input, status: "new", isDuplicate, createdAt: new Date(), updatedAt: new Date() });
      const notification = isDuplicate ? undefined : await persistAdminNotification(tx, {
        type: "lead", title: `New ${type} lead`,
        message: `${name} (${phone}) submitted a ${type} enquiry`,
        link: `/admin/leads/${id}`,
      });
      return { isDuplicate, notification };
    });
    publishAdminNotification(result.notification);
    if (!result.isDuplicate) {
      // Preserve the existing support email; do not await provider I/O while
      // holding a database lock or delaying the public form acknowledgement.
      void sendEmail({
        to: process.env.SMTP_USER || "admin@athoo.pk",
        subject: `New Athoo ${type} lead: ${name}`,
        html: `<div style="font-family:Arial,sans-serif;padding:20px"><h2>New Lead</h2><p><b>Type:</b> ${escapeHtml(type)}</p><p><b>Name:</b> ${escapeHtml(name)}</p><p><b>Phone:</b> ${escapeHtml(phone)}</p>${email ? `<p><b>Email:</b> ${escapeHtml(email)}</p>` : ""}${message ? `<p><b>Message:</b> ${escapeHtml(message)}</p>` : ""}${service ? `<p><b>Service:</b> ${escapeHtml(service)}</p>` : ""}${city ? `<p><b>City:</b> ${escapeHtml(city)}</p>` : ""}</div>`,
        text: `New ${type} lead: ${name} | ${phone}${email ? ` | ${email}` : ""}${message ? `\n${message}` : ""}`,
      }).catch(() => undefined);
    }
    // Duplicate status is private admin data, not a phone/email lookup oracle.
    res.status(201).json({ ok: true });
  } catch (err) {
    if (["55P03", "40P01"].includes(postgresFailure(err).code)) return void res.status(503).set("Retry-After", "2").json({ error: "Please try submitting again shortly.", code: "LEAD_BUSY" });
    logger.error({ err }, "leads submit error");
    res.status(500).json({ error: "Failed to submit. Please try again." });
  }
});

function leadWhere(query: NonNullable<ReturnType<typeof parseLeadQuery>>) {
  const pattern = query.search ? escapeLeadSearch(query.search) : undefined;
  return and(
    query.type !== "all" ? eq(leadsTable.type, query.type) : undefined,
    query.status !== "all" ? eq(leadsTable.status, query.status) : undefined,
    query.from ? gte(leadsTable.createdAt, query.from) : undefined,
    query.toExclusive ? lt(leadsTable.createdAt, query.toExclusive) : undefined,
    pattern ? or(ilike(leadsTable.name, pattern), ilike(leadsTable.phone, pattern), ilike(leadsTable.email, pattern), ilike(leadsTable.message, pattern)) : undefined,
  );
}

// Filter and page in PostgreSQL, not a truncated in-memory copy. One read
// snapshot keeps the visible count, page and global dashboard counts coherent.
adminRouter.get("/", requirePermission("users.read"), async (req: AuthRequest, res: Response) => {
  try {
    const query = parseLeadQuery(req.query);
    if (!query) return void res.status(400).json({ error: "Invalid leads filters or date range." });
    const where = leadWhere(query);
    const result = await db.transaction(async (tx) => {
      const [total] = await tx.select({ total: count() }).from(leadsTable).where(where);
      const leads = await tx.select().from(leadsTable).where(where)
        .orderBy(desc(leadsTable.createdAt), desc(leadsTable.id)).limit(query.limit).offset(query.offset);
      const [counts] = await tx.select({
        new: sql<number>`count(*) filter (where ${leadsTable.status} = 'new')`.mapWith(Number),
        contacted: sql<number>`count(*) filter (where ${leadsTable.status} = 'contacted')`.mapWith(Number),
        converted: sql<number>`count(*) filter (where ${leadsTable.status} = 'converted')`.mapWith(Number),
        duplicates: sql<number>`count(*) filter (where ${leadsTable.isDuplicate} = true)`.mapWith(Number),
      }).from(leadsTable);
      return { leads, total: total?.total ?? 0, limit: query.limit, offset: query.offset, counts };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    res.json(result);
  } catch (err) {
    logger.error({ err }, "admin leads list error");
    res.status(500).json({ error: "Failed to load leads" });
  }
});

// ── GET /api/admin/leads/export (CSV) ────────────────────────────────────────
adminRouter.get("/export", requirePermission("users.read"), async (req: AuthRequest, res: Response) => {
  try {
    const query = parseLeadQuery(req.query);
    if (!query) return void res.status(400).json({ error: "Invalid leads filters or date range." });
    const leads = await db.select().from(leadsTable).where(leadWhere(query)).orderBy(desc(leadsTable.createdAt), desc(leadsTable.id)).limit(5001);
    if (leads.length > 5000) return void res.status(413).json({ error: "Export exceeds 5,000 leads. Narrow your filters and try again." });
    const header = ["ID", "Type", "Name", "Phone", "Email", "Service", "City", "Status", "Source", "Duplicate", "Message", "Created"].map(csvCell).join(",");
    const rows = leads.map((lead) => [
      lead.id, lead.type, lead.name, lead.phone, lead.email || "", lead.service || "",
      lead.city || "", lead.status, lead.source || "", lead.isDuplicate ? "Yes" : "No",
      String(lead.message || "").replace(/\r?\n/g, " "), lead.createdAt?.toISOString() || "",
    ].map(csvCell).join(","));
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="athoo-leads-${new Date().toISOString().split("T")[0]}.csv"`);
    res.send("\uFEFF" + [header, ...rows].join("\n"));
  } catch (err) {
    logger.error({ err }, "admin leads export error");
    res.status(500).json({ error: "Export failed" });
  }
});

// ── GET /api/admin/leads/:id ──────────────────────────────────────────────────
adminRouter.get("/:id", requirePermission("users.read"), async (req: AuthRequest, res: Response) => {
  try {
    const lead = await db.query.leadsTable.findFirst({ where: eq(leadsTable.id, req.params.id) });
    if (!lead) { res.status(404).json({ error: "Lead not found" }); return; }
    res.json({ lead });
  } catch (err) {
    logger.error({ err }, "admin lead get error");
    res.status(500).json({ error: "Failed to load lead" });
  }
});

// ── PATCH /api/admin/leads/:id/status ────────────────────────────────────────
adminRouter.patch("/:id/status", requirePermission("users.write"), async (req: AuthRequest, res: Response) => {
  try {
    if (!isPlainBody(req.body)) return void res.status(400).json({ error: "Invalid lead update" });
    const { status } = req.body;
    if (typeof status !== "string" || !(LEAD_STATUSES as readonly string[]).includes(status)) {
      return void res.status(400).json({ error: "Invalid lead status" });
    }
    const notes = parsePlainText(req.body.notes ?? "", { max: 4000, multiline: true });
    if (notes === null) return void res.status(400).json({ error: "Notes must be text of at most 4000 characters." });
    const extra = { status, updatedAt: new Date(), ...(status === "contacted" ? { contactedAt: new Date() } : {}), ...(notes ? { notes } : {}) };
    const [updated] = await db.update(leadsTable).set(extra).where(eq(leadsTable.id, req.params.id)).returning();
    if (!updated) return void res.status(404).json({ error: "Lead not found" });
    res.json({ lead: updated });
  } catch (err) {
    logger.error({ err }, "admin lead status update error");
    res.status(500).json({ error: "Failed to update lead" });
  }
});

// ── PATCH /api/admin/leads/:id/notes ─────────────────────────────────────────
adminRouter.patch("/:id/notes", requirePermission("users.write"), async (req: AuthRequest, res: Response) => {
  try {
    if (!isPlainBody(req.body)) return void res.status(400).json({ error: "Invalid lead update" });
    const notes = parsePlainText(req.body.notes ?? "", { max: 4000, multiline: true });
    if (notes === null) return void res.status(400).json({ error: "Notes must be text of at most 4000 characters." });
    const [updated] = await db.update(leadsTable).set({ notes: notes || null, updatedAt: new Date() }).where(eq(leadsTable.id, req.params.id)).returning();
    if (!updated) return void res.status(404).json({ error: "Lead not found" });
    res.json({ lead: updated });
  } catch (err) {
    logger.error({ err }, "admin lead notes update error");
    res.status(500).json({ error: "Failed to update notes" });
  }
});

// ── DELETE /api/admin/leads/:id ───────────────────────────────────────────────
adminRouter.delete("/:id", requirePermission("users.write"), async (req: AuthRequest, res: Response) => {
  try {
    await db.delete(leadsTable).where(eq(leadsTable.id, req.params.id));
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "admin lead delete error");
    res.status(500).json({ error: "Failed to delete lead" });
  }
});

export { router as leadsPublicRouter, adminRouter as leadsAdminRouter };
