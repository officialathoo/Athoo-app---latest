import crypto from "node:crypto";
import { Router, type Response } from "express";
import { db } from "@workspace/db";
import {
  auditLogTable,
  providerDocumentsTable,
  providerDocumentUpdateRequestsTable,
  usersTable,
} from "@workspace/db/schema";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  requireAdmin,
  requireAuth,
  requirePermission,
  type AuthRequest,
} from "../middlewares/auth";
import {
  EXPIRING_DOCUMENT_TYPES,
  loadProviderCompliance,
  applyProviderCompliance,
  publishProviderCompliance,
  type ComplianceTransaction,
  type ExpiringDocumentType,
} from "../lib/documentCompliance";
import { persistAdminNotification, publishAdminNotification } from "../lib/adminNotifications";
import { validateDocumentValidity } from "../lib/documentValidity";
import { cleanupReplacedOwnedMedia } from "../lib/mediaLifecycle";
import { logger } from "../lib/logger";
import { notifyUser } from "../lib/notifications";
import { isOwnedUploadObjectPath, normalizeStoredObjectPath } from "../lib/storageSecurity";
import { isCleanOwnedUploadObjectPath } from "../lib/verifiedUploads";
import { postgresFailure } from "../lib/emailClaimLock";
import { renewalFields, renewalQuery, renewalReview } from "../domain/documentRenewalInput";

const providerRouter = Router();
const adminRouter = Router();

class RenewalError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
function respondRenewalError(res: Response, error: unknown) {
  if (error instanceof RenewalError) return res.status(error.status).json({ error: error.message });
  const { code, constraint } = postgresFailure(error);
  if (code === "23505" && constraint === "provider_document_updates_one_pending_uidx") {
    return res.status(409).json({ error: "A replacement for this document is already waiting for review" });
  }
  if (code === "55P03" || code === "40P01") return res.status(503).set("Retry-After", "2").json({ error: "Document renewal is busy. Please try again shortly.", code: "RENEWAL_BUSY" });
  return null;
}

providerRouter.use(requireAuth);
adminRouter.use(requireAuth, requireAdmin);

async function lockProvider(tx: ComplianceTransaction, providerId: string, missingStatus = 403) {
  await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
  const [provider] = await tx.select().from(usersTable).where(eq(usersTable.id, providerId)).for("update");
  if (!provider || provider.role !== "provider") throw new RenewalError(missingStatus, missingStatus === 404 ? "Provider not found" : "Provider account required");
  return provider;
}

async function writeAudit(tx: ComplianceTransaction, req: AuthRequest, action: string, targetId: string, details: Record<string, unknown>) {
  const admin = await tx.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
  await tx.insert(auditLogTable).values({
    id: crypto.randomUUID(),
    adminId: req.user!.userId,
    adminName: admin?.name || "Admin",
    adminRole: admin?.adminRole || req.user!.adminRole,
    action,
    target: "provider_document_update_request",
    targetId,
    details,
    ip: req.ip || req.socket?.remoteAddress || null,
  });
}

providerRouter.get("/", async (req: AuthRequest, res: Response) => {
  try {
    const loaded = await loadProviderCompliance(req.user!.userId);
    if (!loaded) return res.status(403).json({ error: "Provider account required" });
    const requests = await db.select().from(providerDocumentUpdateRequestsTable)
      .where(eq(providerDocumentUpdateRequestsTable.providerId, req.user!.userId))
      .orderBy(desc(providerDocumentUpdateRequestsTable.createdAt))
      .limit(50);
    return res.json({
      documents: loaded.documents,
      requests,
      compliance: loaded.summary,
    });
  } catch (error) {
    logger.error({ err: error, userId: req.user?.userId }, "provider document renewal load failed");
    return res.status(500).json({ error: "Failed to load document renewal status" });
  }
});

providerRouter.post("/", async (req: AuthRequest, res: Response) => {
  try {
    const fields = renewalFields(req.body);
    if (!fields) return res.status(400).json({ error: "Invalid document renewal details" });
    const documentType = fields.documentType as ExpiringDocumentType;
    if (!EXPIRING_DOCUMENT_TYPES.includes(documentType)) return res.status(400).json({ error: "Only CNIC and police verification documents can be renewed here" });
    const url = normalizeStoredObjectPath(fields.url);
    let validity: ReturnType<typeof validateDocumentValidity>;
    try {
      validity = validateDocumentValidity({ documentType, issuedAt: fields.issuedAt, expiresAt: fields.expiresAt, expiryNotApplicable: fields.expiryNotApplicable });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : "Invalid document validity" });
    }

    const { request, provider, notice, duplicate } = await db.transaction(async tx => {
      const provider = await lockProvider(tx, req.user!.userId);
      if (!url || !isOwnedUploadObjectPath(url, provider.id, ["private"]) ||
          !(await isCleanOwnedUploadObjectPath(url, provider.id, ["private"], undefined, tx))) {
        throw new RenewalError(400, "The replacement must use your private upload path and pass security scanning before use");
      }
      const existingPending = await tx.query.providerDocumentUpdateRequestsTable.findFirst({
        where: and(eq(providerDocumentUpdateRequestsTable.providerId, provider.id),
          eq(providerDocumentUpdateRequestsTable.documentType, documentType), eq(providerDocumentUpdateRequestsTable.status, "pending")),
      });
      // Keep the existing duplicate-response contract for clients.
      if (existingPending) return { request: existingPending, provider, notice: undefined, duplicate: true as const };
      const [request] = await tx.insert(providerDocumentUpdateRequestsTable).values({
        id: crypto.randomUUID(), providerId: provider.id, documentType, label: fields.label,
        url, issuedAt: validity.issuedAt, expiresAt: validity.expiresAt,
        expiryNotApplicable: validity.expiryNotApplicable, status: "pending",
      }).returning();
      if (provider.documentComplianceStatus !== "suspended") {
        await tx.update(usersTable).set({
          documentComplianceStatus: "renewal_pending",
          documentComplianceReason: "Your replacement documents are waiting for Athoo review.",
          updatedAt: new Date(),
        }).where(eq(usersTable.id, provider.id));
      }
      const notice = await persistAdminNotification(tx, {
        title: "New document renewal request",
        message: `${provider.name} submitted an updated ${documentType === "police" ? "police verification certificate" : "CNIC image"}.`,
        type: "verification", link: `/admin/document-renewals?focus=${request.id}`,
      });
      return { request, provider, notice, duplicate: false as const };
    });
    if (duplicate) return res.status(409).json({ error: "A replacement for this document is already waiting for review", request });
    publishAdminNotification(notice);
    await notifyUser({
      userId: provider.id,
      title: "Document submitted for review",
      body: `Your updated ${documentType === "police" ? "police verification" : "CNIC"} document was received.`,
      type: "system", link: "/provider/verification-documents",
      data: { source: "document_renewal", requestId: request.id, documentType },
    }).catch(error => logger.warn({ err: error, userId: provider.id }, "document renewal submission notification failed"));

    return res.status(201).json({ request });
  } catch (error) {
    if (respondRenewalError(res, error)) return;
    logger.error({ err: error, userId: req.user?.userId }, "provider document renewal submission failed");
    return res.status(500).json({ error: "Failed to submit document renewal request" });
  }
});

providerRouter.delete("/:id", async (req: AuthRequest, res: Response) => {
  try {
    const { cancelled, transition } = await db.transaction(async tx => {
      await lockProvider(tx, req.user!.userId);
      const [cancelled] = await tx.update(providerDocumentUpdateRequestsTable).set({
        status: "cancelled", updatedAt: new Date(),
      }).where(and(
        eq(providerDocumentUpdateRequestsTable.id, req.params.id),
        eq(providerDocumentUpdateRequestsTable.providerId, req.user!.userId),
        eq(providerDocumentUpdateRequestsTable.status, "pending"),
      )).returning();
      if (!cancelled) throw new RenewalError(404, "Pending renewal request not found");
      return { cancelled, transition: await applyProviderCompliance(tx, req.user!.userId) };
    });
    await publishProviderCompliance(transition).catch(error => logger.warn({ err: error, userId: req.user!.userId }, "document compliance notification failed"));
    return res.json({ request: cancelled });
  } catch (error) {
    if (respondRenewalError(res, error)) return;
    logger.error({ err: error, userId: req.user?.userId }, "provider document renewal cancellation failed");
    return res.status(500).json({ error: "Failed to cancel document renewal request" });
  }
});

adminRouter.get("/", requirePermission("verification.read"), async (req: AuthRequest, res: Response) => {
  try {
    const query = renewalQuery(req.query);
    if (!query) return res.status(400).json({ error: "Invalid renewal filters or pagination" });
    const { status, page, limit, offset, providerId } = query;

    const conditions = [];
    if (status !== "all") conditions.push(eq(providerDocumentUpdateRequestsTable.status, status));
    if (providerId) conditions.push(eq(providerDocumentUpdateRequestsTable.providerId, providerId));
    const whereClause = conditions.length ? and(...conditions) : undefined;
    const providerScope = providerId ? eq(providerDocumentUpdateRequestsTable.providerId, providerId) : undefined;

    const { rows, total, statsRows } = await db.transaction(async tx => {
      const rows = await tx.select({
        request: providerDocumentUpdateRequestsTable,
        providerName: usersTable.name,
        providerPhone: usersTable.phone,
        providerEmail: usersTable.email,
        providerComplianceStatus: usersTable.documentComplianceStatus,
        providerSuspendedAt: usersTable.documentSuspendedAt,
      }).from(providerDocumentUpdateRequestsTable)
        .innerJoin(usersTable, eq(usersTable.id, providerDocumentUpdateRequestsTable.providerId))
        .where(whereClause)
        .orderBy(desc(providerDocumentUpdateRequestsTable.createdAt), desc(providerDocumentUpdateRequestsTable.id))
        .limit(limit)
        .offset(offset);
      const total = await tx.$count(providerDocumentUpdateRequestsTable, whereClause);
      const statsRows = await tx.select({
        pending: sql<number>`count(*) filter (where ${providerDocumentUpdateRequestsTable.status} = 'pending')::int`,
        approved: sql<number>`count(*) filter (where ${providerDocumentUpdateRequestsTable.status} = 'approved')::int`,
        rejected: sql<number>`count(*) filter (where ${providerDocumentUpdateRequestsTable.status} = 'rejected')::int`,
        cancelled: sql<number>`count(*) filter (where ${providerDocumentUpdateRequestsTable.status} = 'cancelled')::int`,
      }).from(providerDocumentUpdateRequestsTable).where(providerScope);
      return { rows, total, statsRows };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });

    const stats=statsRows[0]||{pending:0,approved:0,rejected:0,cancelled:0};
    return res.json({
      requests: rows.map((row)=>({...row.request,provider:{
        id:row.request.providerId,name:row.providerName,phone:row.providerPhone,email:row.providerEmail,
        documentComplianceStatus:row.providerComplianceStatus,documentSuspendedAt:row.providerSuspendedAt,
      }})),
      total:Number(total||0), page, limit,
      stats:{
        pending:Number(stats.pending||0),approved:Number(stats.approved||0),
        rejected:Number(stats.rejected||0),cancelled:Number(stats.cancelled||0),
        all:Number(stats.pending||0)+Number(stats.approved||0)+Number(stats.rejected||0)+Number(stats.cancelled||0),
      },
    });
  } catch (error) {
    logger.error({ err: error }, "admin document renewal list failed");
    return res.status(500).json({ error: "Failed to load document renewal requests" });
  }
});

adminRouter.get("/counts", requirePermission("verification.read"), async (_req, res) => {
  try {
    const [pending] = await db.select({ count: sql<number>`count(*)::int` })
      .from(providerDocumentUpdateRequestsTable)
      .where(eq(providerDocumentUpdateRequestsTable.status, "pending"));
    return res.json({ pending: Number(pending?.count || 0) });
  } catch {
    return res.status(500).json({ error: "Failed to load renewal counts" });
  }
});

adminRouter.get("/:id", requirePermission("verification.read"), async (req, res) => {
  try {
    const [row] = await db.select({
      request: providerDocumentUpdateRequestsTable,
      providerName: usersTable.name,
      providerPhone: usersTable.phone,
      providerEmail: usersTable.email,
      providerComplianceStatus: usersTable.documentComplianceStatus,
      providerSuspendedAt: usersTable.documentSuspendedAt,
    }).from(providerDocumentUpdateRequestsTable)
      .innerJoin(usersTable, eq(usersTable.id, providerDocumentUpdateRequestsTable.providerId))
      .where(eq(providerDocumentUpdateRequestsTable.id, String(req.params.id)))
      .limit(1);
    if (!row) return res.status(404).json({ error: "Renewal request not found" });
    return res.json({ request: { ...row.request, provider: {
      id: row.request.providerId, name: row.providerName, phone: row.providerPhone, email: row.providerEmail,
      documentComplianceStatus: row.providerComplianceStatus, documentSuspendedAt: row.providerSuspendedAt,
    } } });
  } catch (error) {
    logger.error({ err: error, documentId: req.params.id }, "admin document renewal detail failed");
    return res.status(500).json({ error: "Failed to load document renewal request" });
  }
});

adminRouter.patch("/:id", requirePermission("verification.write"), async (req: AuthRequest, res: Response) => {
  try {
    const review = renewalReview(req.body);
    if (!review) return res.status(400).json({ error: "Status must be approved or rejected; rejection requires a clear reason of 3–4,000 characters." });
    const { decision, note } = review;

    const target = await db.query.providerDocumentUpdateRequestsTable.findFirst({
      where: eq(providerDocumentUpdateRequestsTable.id, req.params.id), columns: { providerId: true },
    });
    if (!target) return res.status(404).json({ error: "Renewal request not found" });
    const { request, provider, previousUrl, transition } = await db.transaction(async tx => {
      const provider = await lockProvider(tx, target.providerId, 404);
      const request = await tx.query.providerDocumentUpdateRequestsTable.findFirst({ where: and(
        eq(providerDocumentUpdateRequestsTable.id, req.params.id), eq(providerDocumentUpdateRequestsTable.providerId, provider.id),
      ) });
      if (!request) throw new RenewalError(404, "Renewal request not found");
      if (request.status !== "pending") throw new RenewalError(409, `This request is already ${request.status}`);
      if (decision === "approved" && !(await isCleanOwnedUploadObjectPath(request.url, provider.id, ["private"], undefined, tx))) {
        throw new RenewalError(409, "This replacement has not passed upload security checks. Reject it or ask the provider to submit a verified replacement.");
      }
      let previousUrl: string | null = null;
      const [reviewed] = await tx.update(providerDocumentUpdateRequestsTable).set({
        status: decision,
        rejectionNote: decision === "rejected" ? note : null,
        reviewedBy: req.user!.userId,
        reviewedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(
        eq(providerDocumentUpdateRequestsTable.id, request.id),
        eq(providerDocumentUpdateRequestsTable.status, "pending"),
      )).returning();
      if (!reviewed) throw new RenewalError(409, "This request was reviewed by another administrator");

      if (decision === "approved") {
        const current = await tx.query.providerDocumentsTable.findFirst({ where: and(
          eq(providerDocumentsTable.providerId, provider.id),
          eq(providerDocumentsTable.type, request.documentType),
        ) });
        previousUrl = current?.url || null;
        const documentPatch = {
          label: request.label,
          url: request.url,
          status: "approved",
          rejectionNote: null,
          reviewedBy: req.user!.userId,
          reviewedAt: new Date(),
          issuedAt: request.issuedAt,
          expiresAt: request.expiresAt,
          expiryNotApplicable: request.expiryNotApplicable,
          expiryReminder30SentAt: null,
          expiryReminder7SentAt: null,
          expiryReminder1SentAt: null,
          expiryNoticeSentAt: null,
          updatedAt: new Date(),
        };
        if (current) await tx.update(providerDocumentsTable).set(documentPatch).where(eq(providerDocumentsTable.id, current.id));
        else await tx.insert(providerDocumentsTable).values({
          id: crypto.randomUUID(),
          providerId: provider.id,
          type: request.documentType,
          createdAt: new Date(),
          ...documentPatch,
        });

        if (request.documentType === "cnic_front" || request.documentType === "cnic_back") {
          await tx.update(usersTable).set({
            cnicExpiry: request.expiresAt ? request.expiresAt.toISOString().slice(0, 10) : null,
            cnicLifetime: request.expiryNotApplicable,
            updatedAt: new Date(),
          }).where(eq(usersTable.id, provider.id));
        }
      }
      const transition = await applyProviderCompliance(tx, provider.id);
      await writeAudit(tx, req, `provider_document_renewal_${decision}`, request.id, {
        providerId: provider.id, providerName: provider.name,
        documentType: request.documentType, rejectionNote: decision === "rejected" ? note : null,
      });
      return { request: reviewed, provider, previousUrl, transition };
    });

    if (decision === "approved" && previousUrl && previousUrl !== request.url) {
      cleanupReplacedOwnedMedia(previousUrl, request.url, provider.id);
    }

    await publishProviderCompliance(transition).catch(error => logger.warn({ err: error, userId: provider.id }, "document compliance notification failed"));

    await notifyUser({
      userId: provider.id,
      title: decision === "approved" ? "Updated document approved" : "Updated document needs correction",
      body: decision === "approved"
        ? `Your updated ${request.documentType === "police" ? "police verification" : "CNIC"} document was approved.`
        : note,
      type: "system",
      link: "/provider/verification-documents",
      data: { source: "document_renewal", requestId: request.id, documentType: request.documentType, status: decision },
      email: {
        category: "security",
        templateKey: "account_status",
        dedupeKey: `document-renewal-review:${request.id}:${decision}`,
        variables: {
          status: decision === "approved" ? "document approved" : "document rejected",
          reason: decision === "approved" ? "Your updated verification document was approved." : note,
        },
      },
    }).catch(() => undefined);
    return res.json({ request });
  } catch (error) {
    if (respondRenewalError(res, error)) return;
    logger.error({ err: error, documentId: req.params.id }, "admin document renewal review failed");
    return res.status(500).json({ error: "Failed to review document renewal request" });
  }
});

export { adminRouter as documentRenewalsAdminRouter };
export default providerRouter;
