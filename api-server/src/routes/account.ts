import { normalizeNewPhone, newPhoneChangeId, isPhoneChangeIdFor, phoneChangeCodeHash, PHONE_CHANGE_TTL_SECONDS, PHONE_CHANGE_RESEND_SECONDS, PHONE_CHANGE_MAX_ATTEMPTS } from "../lib/phoneChangePolicy";
import { otpHashMatches, accountUnavailableResponse } from "../lib/authOtpPolicy";
import { deliverAuthenticationOtp, getOtpDeliveryChannels } from "../lib/otpDelivery";
import { disconnectSessions } from "../lib/sessionConnections";
import { toSelfUser } from "../lib/selfUser";
import { parsePlainText } from "../lib/contentSecurity";
import { UPLOADED_IMAGE_TYPES } from "../lib/uploadContentPolicy";
import { revokeAllUserSessions, commitAccountPasswordChange, validNewAccountPassword, lockAccountSessionChanges, lockActiveSession, revokeAccountSessionsInTransaction } from "../lib/session";
import { lockEmailClaim, postgresFailure } from "../lib/emailClaimLock";
import { normalizeEmailAddress, queuePasswordChangedEmail, sendEmailChallenge, verifyEmailChallenge } from "../lib/emailAuth";
import { queueEmail } from "../lib/emailDelivery";
import { notifyUser } from "../lib/notifications";
import { emitToRole, emitToUser } from "../lib/eventBus";
import { Router, type Response } from "express";
import { logger } from "../lib/logger";
import crypto from "crypto";
import * as bcrypt from "bcryptjs";
import { db } from "@workspace/db";
import { normalizeStoredObjectPath } from "../lib/storageSecurity";
import { isCleanOwnedUploadObjectPath } from "../lib/verifiedUploads";
import { cleanupReplacedOwnedMedia } from "../lib/mediaLifecycle";
import { recordUserEvent } from "../lib/userAudit";
import { createAdminNotification, persistAdminNotification, publishAdminNotification } from "../lib/adminNotifications";
import { lockProviderApproval } from "../lib/providerApprovalLock";
import {
  usersTable,
  accountDeletionRequestsTable,
  phoneChangeRequestsTable,
  serviceAddRequestsTable,
  serviceCategoriesTable,
  auditLogTable,
} from "@workspace/db/schema";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import {
  requireAuth,
  requireAuthAllowDeactivated,
  requireAdmin,
  requirePermission,
  type AuthRequest,
  signPurposeToken,
  verifyToken,
} from "../middlewares/auth";
import { normalizeSessionDeviceId } from "../lib/session";
import {
  cleanAccountAction,
  cleanAccountStepUpChannel,
  getAccountStepUpOptions,
  requestAccountStepUpCode,
  verifyAccountStepUpCode,
  type AccountAction,
} from "../lib/accountStepUp";

const router = Router();
const id = () => crypto.randomUUID();


// Endpoints that must remain reachable for soft-deactivated / pending-deletion users
router.post("/reactivate", requireAuthAllowDeactivated, async (req: AuthRequest, res) => {
  const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
  await db
    .update(usersTable)
    .set({ isDeactivated: false, accountStatus: "active", deletionScheduledAt: null, updatedAt: new Date() })
    .where(eq(usersTable.id, req.user!.userId));
  if (user?.email) {
    void queueEmail({
      userId: user.id,
      to: user.email,
      templateKey: "account_status",
      category: "security",
      dedupeKey: `account-reactivated:${user.id}:${Date.now()}`,
      variables: { name: user.name, status: "active", reason: "Your account was reactivated successfully.", category: "security" },
    }).catch(() => undefined);
  }
  return res.json({ success: true });
});

router.post("/delete-request/cancel", requireAuthAllowDeactivated, async (req: AuthRequest, res) => {
  try {
    const pending = await db.query.accountDeletionRequestsTable.findFirst({
      where: and(
        eq(accountDeletionRequestsTable.userId, req.user!.userId),
        eq(accountDeletionRequestsTable.status, "pending"),
      ),
    });
    if (pending) {
      await db
        .update(accountDeletionRequestsTable)
        .set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() })
        .where(eq(accountDeletionRequestsTable.id, pending.id));
    }
    await db
      .update(usersTable)
      .set({
        accountStatus: "active",
        deletionScheduledAt: null,
        isDeactivated: false,
        updatedAt: new Date(),
      })
      .where(eq(usersTable.id, req.user!.userId));
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (user?.email) {
      void queueEmail({
        userId: user.id,
        to: user.email,
        templateKey: "account_status",
        category: "security",
        dedupeKey: `account-deletion-cancelled:${user.id}:${Date.now()}`,
        variables: { name: user.name, status: "active", reason: "Your account deletion request was cancelled.", category: "security" },
      }).catch(() => undefined);
    }
    return res.json({ success: true });
  } catch (e) {
    logger.error({ err: e }, "account.cancel-delete error");
    return res.status(500).json({ error: "Failed to cancel deletion" });
  }
});

router.use(requireAuth);

function stepUpTokenPurpose(action: AccountAction): string {
  return `account_action:${action}`;
}

async function requireAccountActionCredential(
  req: AuthRequest,
  res: Response,
  user: typeof usersTable.$inferSelect,
  action: AccountAction,
): Promise<"password" | "otp" | null> {
  const password = typeof req.body?.password === "string" ? req.body.password : null;
  const verificationToken = typeof req.body?.verificationToken === "string" ? req.body.verificationToken.trim() : null;
  if (password !== null && verificationToken) {
    res.status(400).json({ error: "Choose password or a verification code, not both.", code: "STEP_UP_METHOD_CONFLICT" });
    return null;
  }
  if (password !== null) {
    if (!user.password) {
      res.status(400).json({ error: "This account does not have a password. Use a mobile or email code.", code: "PASSWORD_UNAVAILABLE" });
      return null;
    }
    if (password.length < 1 || password.length > 256 || !(await bcrypt.compare(password, user.password))) {
      res.status(400).json({ error: "Password is incorrect.", code: "PASSWORD_INCORRECT" });
      return null;
    }
    return "password";
  }
  if (verificationToken) {
    if (verificationToken.length > 4096) {
      res.status(400).json({ error: "Verification expired. Request a new code.", code: "STEP_UP_INVALID" });
      return null;
    }
    const decoded = verifyToken(verificationToken);
    const currentDeviceId = normalizeSessionDeviceId(req.headers["x-athoo-device-id"]);
    const valid = decoded
      && decoded.tokenType === "purpose"
      && decoded.purpose === stepUpTokenPurpose(action)
      && decoded.userId === user.id
      && decoded.role === user.role
      && decoded.sessionId === req.user!.sessionId
      && (decoded.deviceId || null) === currentDeviceId;
    if (!valid) {
      res.status(403).json({ error: "Verification expired or does not match this action. Request a new code.", code: "STEP_UP_INVALID" });
      return null;
    }
    return "otp";
  }
  res.status(400).json({ error: "Confirm this action with your password or a one-time code.", code: "STEP_UP_REQUIRED" });
  return null;
}

router.get("/step-up/options", async (req: AuthRequest, res) => {
  try {
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    return res.json(await getAccountStepUpOptions(user));
  } catch (error) {
    logger.error({ err: error, userId: req.user!.userId }, "account step-up options failed");
    return res.status(500).json({ error: "Unable to load account verification options" });
  }
});

router.post("/step-up/request", async (req: AuthRequest, res) => {
  try {
    const action = cleanAccountAction(req.body?.action);
    const channel = cleanAccountStepUpChannel(req.body?.channel);
    if (!action || !channel) return res.status(400).json({ error: "A valid account action and delivery method are required.", code: "STEP_UP_REQUEST_INVALID" });
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    const result = await requestAccountStepUpCode({ user, action, channel });
    if (!result.success) {
      const status = ["OTP_RESEND_COOLDOWN", "OTP_REQUEST_IN_PROGRESS"].includes(result.errorCode || "") ? 429 : 503;
      return res.status(status).json({
        error: status === 429
          ? `Please wait ${result.resendAfterSeconds} seconds before requesting another code.`
          : "Verification code delivery is temporarily unavailable. Choose another method or try again.",
        code: result.errorCode,
        retryAfterSeconds: result.resendAfterSeconds,
      });
    }
    return res.json({
      success: true,
      destination: result.destination,
      expiresInSeconds: result.expiresInSeconds,
      resendAfterSeconds: result.resendAfterSeconds,
      ...(result.code ? { code: result.code } : {}),
    });
  } catch (error) {
    logger.error({ err: error, userId: req.user!.userId }, "account step-up request failed");
    return res.status(500).json({ error: "Unable to send the verification code" });
  }
});

router.post("/step-up/verify", async (req: AuthRequest, res) => {
  try {
    const action = cleanAccountAction(req.body?.action);
    const channel = cleanAccountStepUpChannel(req.body?.channel);
    const code = String(req.body?.code || "").trim();
    if (!action || !channel || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: "Enter the valid 6-digit verification code.", code: "OTP_INVALID" });
    }
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    const verified = await verifyAccountStepUpCode({ user, action, channel, code });
    if (!verified.success) {
      const status = verified.code === "OTP_ATTEMPT_LIMIT" || verified.code === "EMAIL_OTP_ATTEMPT_LIMIT" ? 429 : 400;
      return res.status(status).json({
        error: verified.code?.includes("EXPIRED")
          ? "The verification code expired. Request a new code."
          : status === 429
            ? "Too many incorrect attempts. Request a new code."
            : "The verification code is incorrect.",
        code: verified.code,
        attemptsRemaining: verified.attemptsRemaining,
      });
    }
    const verificationToken = signPurposeToken({
      userId: user.id,
      role: user.role,
      sessionId: req.user!.sessionId,
      purpose: stepUpTokenPurpose(action),
      deviceId: normalizeSessionDeviceId(req.headers["x-athoo-device-id"]) ?? undefined,
    }, "5m");
    return res.json({ success: true, verificationToken, expiresInSeconds: 300 });
  } catch (error) {
    logger.error({ err: error, userId: req.user!.userId }, "account step-up verification failed");
    return res.status(500).json({ error: "Unable to verify the code" });
  }
});

// PROFILE — get current user profile
router.get("/profile", async (req: AuthRequest, res) => {
  try {
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    const safe = toSelfUser(user);
    return res.json({ user: safe });
  } catch (e) {
    logger.error({ err: e }, "account.profile.get error");
    return res.status(500).json({ error: "Failed to load profile" });
  }
});

// PROFILE — update editable fields
router.patch("/profile", async (req: AuthRequest, res) => {
  try {
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body)) {
      return res.status(400).json({ error: "Profile updates must be an object" });
    }
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) {
      const name = parsePlainText(body.name, { min: 2, max: 80 });
      if (name === null) return res.status(400).json({ error: "Name must be between 2 and 80 characters" });
      patch.name = name;
    }
    if (body.bio !== undefined) {
      const bio = parsePlainText(body.bio ?? "", { min: 0, max: 500, multiline: true });
      if (bio === null) return res.status(400).json({ error: "Bio must be 500 characters or fewer" });
      patch.bio = bio || null;
    }
    if (body.experience !== undefined) {
      if (user.role !== "provider") return res.status(403).json({ error: "Provider account required" });
      const experience = parsePlainText(body.experience ?? "", { min: 0, max: 120 });
      if (experience === null) return res.status(400).json({ error: "Experience must be 120 characters or fewer" });
      patch.experience = experience || null;
    }
    if (body.location !== undefined) {
      const location = parsePlainText(body.location ?? "", { min: 0, max: 160 });
      if (location === null) return res.status(400).json({ error: "Location must be 160 characters or fewer" });
      patch.location = location || null;
    }
    if (body.profileImage !== undefined) {
      if (body.profileImage !== null && typeof body.profileImage !== "string") {
        return res.status(400).json({ error: "Invalid profile photo reference" });
      }
      const profileImage = normalizeStoredObjectPath(body.profileImage);
      // Stronger successor to isOwnedUploadObjectPath(profileImage, ...): ownership alone is insufficient.
      if (profileImage && !(await isCleanOwnedUploadObjectPath(profileImage, user.id, ["shared", "private"], UPLOADED_IMAGE_TYPES))) return res.status(400).json({ error: "Profile photo must be uploaded through your Athoo account and pass security scanning before use" });
      patch.profileImage = profileImage || null;
    }
    if (body.profileColor !== undefined) {
      const color = parsePlainText(body.profileColor ?? "", { max: 7 });
      if (color === null || (color !== "" && !/^#[0-9a-f]{6}$/i.test(color))) return res.status(400).json({ error: "Invalid profile color" });
      patch.profileColor = color || null;
    }
    if (body.language === "en" || body.language === "ur") patch.language = body.language;
    const forbidden = ["fatherName", "cnicNumber", "email", "phone", "role", "services", "ratePerHour", "isAvailable", "maxTravelDistanceKm", "verificationStatus", "isVerified", "biometricEnabled"];
    const attempted = forbidden.filter((field) => body[field] !== undefined);
    if (attempted.length) return res.status(403).json({ error: `Profile field changes require the approved workflow: ${attempted.join(", ")}` });
    if (Object.keys(patch).length === 1) return res.status(400).json({ error: "No valid fields to update" });
    const [updated] = await db.update(usersTable).set(patch).where(eq(usersTable.id, user.id)).returning();
    if (body.profileImage !== undefined) cleanupReplacedOwnedMedia(user.profileImage, updated.profileImage, user.id);
    void recordUserEvent({
      actorId: user.id,
      actorName: user.name,
      actorRole: user.role,
      action: "account.profile_updated",
      target: "user",
      targetId: user.id,
      details: { fields: Object.keys(patch).filter((field) => field !== "updatedAt") },
      ip: req.ip ?? null,
    });
    const safe = toSelfUser(updated);
    return res.json({ user: safe });
  } catch (e) {
    logger.error({ err: e }, "account.profile error");
    return res.status(500).json({ error: "Failed to update profile" });
  }
});

// PASSWORD — change with old-password verification
router.post("/password", async (req: AuthRequest, res) => {
  try {
    const { oldPassword, newPassword } = req.body ?? {};
    if (!validNewAccountPassword(newPassword)) {
      return res.status(400).json({ error: "Password must be at least 8 characters and at most 72 UTF-8 bytes", code: "INVALID_PASSWORD" });
    }
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    if (user.password) {
      if (typeof oldPassword !== "string" || oldPassword.length > 1024) return res.status(400).json({ error: "Current password is required" });
      const ok = await bcrypt.compare(oldPassword, user.password);
      if (!ok) return res.status(400).json({ error: "Old password is incorrect", code: "CURRENT_PASSWORD_INVALID" });
    }
    const hashed = await bcrypt.hash(newPassword, 10);
    const changed = await commitAccountPasswordChange({
      userId: user.id, sessionId: req.user!.sessionId!, expectedPassword: user.password ?? null, passwordHash: hashed,
    });
    if (!changed) return res.status(409).json({ error: "Your sign-in or password changed. Please sign in again before changing your password.", code: "PASSWORD_CHANGE_CONFLICT" });
    void queuePasswordChangedEmail(user, "changed").catch(() => undefined);
    void recordUserEvent({
      actorId: user.id,
      actorName: user.name,
      actorRole: user.role,
      action: "account.password_changed",
      target: "user",
      targetId: user.id,
      details: { method: "current_credential", sessionsRevoked: true },
      ip: req.ip ?? null,
    });
    return res.json({ success: true });
  } catch (e) {
    logger.error({ err: e }, "account.password error");
    return res.status(500).json({ error: "Failed to change password" });
  }
});

// DEACTIVATE — temporary
router.post("/deactivate", async (req: AuthRequest, res) => {
  try {
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    const verificationMethod = await requireAccountActionCredential(req, res, user, "deactivate");
    if (!verificationMethod) return;
    await db.transaction(async (tx) => {
      await tx
        .update(usersTable)
        .set({ isDeactivated: true, accountStatus: "deactivated", updatedAt: new Date() })
        .where(eq(usersTable.id, user.id));
      await tx.insert(auditLogTable).values({
        id: id(), adminId: user.id, adminName: user.name, adminRole: user.role,
        action: "account.self_deactivated", target: "user", targetId: user.id,
        details: { verificationMethod }, ip: req.ip ?? null,
      });
    });
    await revokeAllUserSessions(user.id, "account_deactivated");
    if (user.email) {
      void queueEmail({
        userId: user.id,
        to: user.email,
        templateKey: "account_status",
        category: "security",
        dedupeKey: `account-deactivated:${user.id}:${Date.now()}`,
        variables: { name: user.name, status: "deactivated", reason: "Your account was temporarily deactivated.", category: "security" },
      }).catch(() => undefined);
    }
    return res.json({ success: true });
  } catch (e) {
    logger.error({ err: e }, "account.deactivate error");
    return res.status(500).json({ error: "Failed to deactivate account" });
  }
});

// DELETION — schedules deletion 7 days out, can be cancelled until then
router.post("/delete-request", async (req: AuthRequest, res) => {
  try {
    const { reason } = req.body ?? {};
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    const verificationMethod = await requireAccountActionCredential(req, res, user, "delete");
    if (!verificationMethod) return;
    const cleanReason = reason ? String(reason).trim().slice(0, 500) : null;
    const existingPending = await db.query.accountDeletionRequestsTable.findFirst({
      where: and(
        eq(accountDeletionRequestsTable.userId, user.id),
        eq(accountDeletionRequestsTable.status, "pending"),
      ),
      orderBy: desc(accountDeletionRequestsTable.createdAt),
    });
    if (existingPending) {
      return res.json({ success: true, scheduledDeleteAt: existingPending.scheduledDeleteAt, duplicate: true });
    }
    const scheduledDeleteAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const newId = id();
    const inserted = await db.transaction(async (tx) => {
      const [created] = await tx.insert(accountDeletionRequestsTable).values({
        id: newId,
        userId: user.id,
        reason: cleanReason,
        scheduledDeleteAt,
        status: "pending",
      }).onConflictDoNothing().returning({ id: accountDeletionRequestsTable.id });
      if (!created) return false;
      await tx
        .update(usersTable)
        .set({
          accountStatus: "pending_deletion",
          deletionScheduledAt: scheduledDeleteAt,
          isDeactivated: true,
          updatedAt: new Date(),
        })
        .where(eq(usersTable.id, user.id));
      await tx.insert(auditLogTable).values({
        id: id(), adminId: user.id, adminName: user.name, adminRole: user.role,
        action: "account.self_deletion_requested", target: "account_deletion_request", targetId: newId,
        details: { verificationMethod, hasReason: Boolean(cleanReason), scheduledDeleteAt: scheduledDeleteAt.toISOString() },
        ip: req.ip ?? null,
      });
      return true;
    });
    if (!inserted) {
      const concurrent = await db.query.accountDeletionRequestsTable.findFirst({
        where: and(eq(accountDeletionRequestsTable.userId, user.id), eq(accountDeletionRequestsTable.status, "pending")),
        orderBy: desc(accountDeletionRequestsTable.createdAt),
      });
      if (concurrent) return res.json({ success: true, scheduledDeleteAt: concurrent.scheduledDeleteAt, duplicate: true });
      return res.status(409).json({ error: "A deletion request is already being processed. Please refresh and try again.", code: "DELETION_REQUEST_CONFLICT" });
    }
    await revokeAllUserSessions(user.id, "account_deletion_requested");
    await createAdminNotification({
      title: "Account deletion requested",
      message: `${user.name} (${user.role}) scheduled deletion`,
      type: "deletion",
      link: `/admin/requests?tab=deletions&status=pending&focus=${newId}`,
    });
    if (user.email) {
      void queueEmail({
        userId: user.id,
        to: user.email,
        templateKey: "account_status",
        category: "security",
        dedupeKey: `account-pending-deletion:${user.id}:${scheduledDeleteAt.toISOString()}`,
        variables: {
          name: user.name,
          status: "pending deletion",
          reason: `Your account is scheduled for deletion on ${scheduledDeleteAt.toISOString()}. You can cancel before that date.`,
          category: "security",
        },
      }).catch(() => undefined);
    }
    return res.json({ success: true, scheduledDeleteAt });
  } catch (e) {
    logger.error({ err: e }, "account.delete-request error");
    return res.status(500).json({ error: "Failed to schedule deletion" });
  }
});

// EMAIL change — provider-neutral verification challenge, then update
router.post("/email/request", async (req: AuthRequest, res) => {
  try {
    const normalizedEmail = normalizeEmailAddress(req.body?.newEmail);
    if (!normalizedEmail) return res.status(400).json({ error: "Valid new email required", code: "INVALID_EMAIL" });
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    if (normalizeEmailAddress(user.email) === normalizedEmail && user.emailVerified) {
      return res.json({ success: true, alreadyVerified: true, email: normalizedEmail });
    }
    const taken = await db.query.usersTable.findFirst({
      where: and(sql`lower(trim(${usersTable.email})) = ${normalizedEmail}`, ne(usersTable.id, user.id)),
    });
    if (taken) return res.status(409).json({ error: "Email address already in use", code: "EMAIL_IN_USE" });
    const result = await sendEmailChallenge({
      userId: user.id,
      email: normalizedEmail,
      name: user.name,
      role: user.role,
      purpose: "email_change",
    });
    if (!result.success) {
      const status = result.errorCode === "EMAIL_OTP_RESEND_COOLDOWN" ? 429 : 503;
      return res.status(status).json({
        error: result.errorCode === "EMAIL_OTP_RESEND_COOLDOWN"
          ? `Please wait ${result.resendAfterSeconds} seconds before requesting another code.`
          : "The email verification code could not be delivered.",
        code: result.errorCode,
        retryAfterSeconds: result.resendAfterSeconds,
      });
    }
    return res.json({
      success: true,
      email: normalizedEmail,
      expiresInSeconds: result.expiresInSeconds,
      resendAfterSeconds: result.resendAfterSeconds,
      ...(result.code ? { code: result.code } : {}),
    });
  } catch (error) {
    logger.error({ err: error }, "account.email-change request failed");
    return res.status(500).json({ error: "Failed to send email verification code" });
  }
});

router.post("/email/verify", async (req: AuthRequest, res) => {
  try {
    const normalizedEmail = normalizeEmailAddress(req.body?.newEmail);
    const code = String(req.body?.code || "").trim();
    if (!normalizedEmail || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: "New email and a valid 6-digit code are required", code: "EMAIL_OTP_REQUIRED" });
    }
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    if (!user) return res.status(404).json({ error: "User not found" });
    const taken = await db.query.usersTable.findFirst({
      where: and(sql`lower(trim(${usersTable.email})) = ${normalizedEmail}`, ne(usersTable.id, user.id)),
    });
    if (taken) return res.status(409).json({ error: "Email address already in use", code: "EMAIL_IN_USE" });
    const verified = await verifyEmailChallenge({
      userId: user.id,
      email: normalizedEmail,
      purpose: "email_change",
      code,
      role: user.role,
    });
    if (!verified.success) {
      const status = verified.code === "EMAIL_OTP_ATTEMPT_LIMIT" ? 429 : 400;
      return res.status(status).json({
        error: verified.code === "EMAIL_OTP_EXPIRED"
          ? "Email code expired. Request a new code."
          : verified.code === "EMAIL_OTP_ATTEMPT_LIMIT"
            ? "Too many incorrect attempts. Request a new code."
            : "Email verification code is incorrect.",
        code: verified.code,
        attemptsRemaining: verified.attemptsRemaining,
      });
    }
    const oldEmail = normalizeEmailAddress(user.email);
    try {
      const outcome = await db.transaction(async tx => {
        await lockEmailClaim(tx, normalizedEmail);
        // Recheck after proof and under the same lock that serializes public
        // registration. A stale code cannot overwrite a concurrent change.
        const [current] = await tx.select({
          id: usersTable.id, email: usersTable.email, role: usersTable.role,
          emailVerified: usersTable.emailVerified,
        }).from(usersTable).where(eq(usersTable.id, user.id)).for("update");
        if (!current || current.role !== user.role || normalizeEmailAddress(current.email) !== oldEmail
          || current.emailVerified !== user.emailVerified) return "stale";
        const claimed = await tx.query.usersTable.findFirst({
          where: and(sql`lower(trim(${usersTable.email})) = ${normalizedEmail}`, ne(usersTable.id, user.id)),
          columns: { id: true },
        });
        if (claimed) return "claimed";
        await tx.update(usersTable).set({ email: normalizedEmail, emailVerified: true, updatedAt: new Date() })
          .where(eq(usersTable.id, user.id));
        return "updated";
      });
      if (outcome === "claimed") return res.status(409).json({ error: "Email address already in use", code: "EMAIL_IN_USE" });
      if (outcome === "stale") return res.status(409).json({ error: "Your email details changed. Request a new verification code.", code: "EMAIL_CHANGE_CONFLICT" });
    } catch (error: unknown) {
      const { code, constraint } = postgresFailure(error);
      if (code === "23505" && constraint === "users_verified_email_lower_uidx") {
        return res.status(409).json({ error: "Email address already verified on another account", code: "EMAIL_IN_USE" });
      }
      if (code === "55P03" || code === "40P01") {
        res.setHeader("Retry-After", "3");
        return res.status(503).json({ error: "Email change is temporarily busy. Request a new verification code and try again.", code: "EMAIL_CHANGE_BUSY" });
      }
      throw error;
    }
    await revokeAllUserSessions(req.user!.userId, "email_changed");
    const variables = { name: user.name, email: normalizedEmail, timestamp: new Date().toISOString(), category: "security" };
    void queueEmail({
      userId: user.id,
      to: normalizedEmail,
      templateKey: "email_changed",
      category: "security",
      dedupeKey: `email-changed-new:${user.id}:${normalizedEmail}`,
      variables,
    }).catch(() => undefined);
    if (oldEmail && oldEmail !== normalizedEmail) {
      void queueEmail({
        userId: null,
        to: oldEmail,
        templateKey: "email_changed",
        category: "security",
        dedupeKey: `email-changed-old:${user.id}:${normalizedEmail}`,
        variables,
        metadata: { previousAddressAlert: true, userId: user.id },
      }).catch(() => undefined);
    }
    return res.json({ success: true, email: normalizedEmail, emailVerified: true, signedOut: true });
  } catch (error) {
    logger.error({ err: error }, "account.email-change verify failed");
    return res.status(500).json({ error: "Failed to verify email change" });
  }
});

// PHONE change: verify the current account, then prove possession of the new number.
router.post("/phone/request", async (req: AuthRequest, res) => {
  const newPhone = normalizeNewPhone(req.body?.newPhone);
  if (!newPhone) return res.status(400).json({ error: "Enter a valid Pakistani mobile number.", code: "PHONE_INVALID" });
  const { userId, sessionId } = req.user!;
  if (!sessionId) return res.status(401).json({error: "Sign in again."});
  try {
    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, userId) });
    if (!user || !["customer", "provider"].includes(user.role)) return res.status(403).json({error: "Phone change unavailable."});
    if (normalizeNewPhone(user.phone) === newPhone) return res.status(400).json({error: "Enter a different mobile number."});
    if (!await requireAccountActionCredential(req, res, user, "phone_change")) return;
    const code = crypto.randomInt(100000, 1000000).toString();
    const requestId = newPhoneChangeId(user, sessionId);
    const reserved = await db.transaction(async tx => {
      await lockAccountSessionChanges(tx, userId);
      if (!await lockActiveSession(tx, sessionId, userId)) return "stale";
      const [current] = await tx.select().from(usersTable).where(eq(usersTable.id, userId)).for("update");
      if (!current || accountUnavailableResponse(current) || !isPhoneChangeIdFor(requestId, current, sessionId)) return "stale";
      const latest = await tx.query.phoneChangeRequestsTable.findFirst({
        where: eq(phoneChangeRequestsTable.userId, userId), orderBy: desc(phoneChangeRequestsTable.createdAt),
      });
      if (latest?.createdAt && Date.now() - latest.createdAt.getTime() < PHONE_CHANGE_RESEND_SECONDS * 1000) return "cooldown";
      if (await tx.query.usersTable.findFirst({where: eq(usersTable.phone, newPhone), columns: {id: true}})) return "claimed";
      // Expire every previous challenge. New challenge stays unusable until delivery succeeds.
      await tx.update(phoneChangeRequestsTable).set({ expiresAt: new Date(0) }).where(eq(phoneChangeRequestsTable.userId, userId));
      await tx.insert(phoneChangeRequestsTable).values({
        id: requestId, userId, newPhone, otpCode: phoneChangeCodeHash(requestId, newPhone, code),
        expiresAt: new Date(0), attempts: 0, maxAttempts: PHONE_CHANGE_MAX_ATTEMPTS, verified: false,
      });
      return "reserved";
    });
    if (reserved === "stale") return res.status(401).json({error: "Your session changed. Sign in again."});
    if (reserved === "claimed") return res.status(409).json({error: "This number is already registered.", code: "PHONE_IN_USE"});
    if (reserved === "cooldown") return res.status(429).set("Retry-After", String(PHONE_CHANGE_RESEND_SECONDS)).json({error: "Wait 60 seconds before requesting another code.", code: "OTP_RESEND_COOLDOWN"});
    const delivered = await deliverAuthenticationOtp({
      otpId: requestId, phone: newPhone, code, purpose: "phone_change_new", role: user.role === "provider" ? "provider" : "customer",
      expiresMinutes: PHONE_CHANGE_TTL_SECONDS / 60, userId, userName: user.name,
      deliveryChannels: getOtpDeliveryChannels().filter(channel => channel !== "email"),
    });
    if (!delivered.delivered) return res.status(503).json({error: "Unable to deliver a code to the new number. Try again later.", code: "OTP_DELIVERY_UNAVAILABLE"});
    const activated = await db.transaction(async tx => {
      await lockAccountSessionChanges(tx, userId);
      if (!await lockActiveSession(tx, sessionId, userId)) return false;
      const [current] = await tx.select().from(usersTable).where(eq(usersTable.id, userId)).for("update");
      if (!current || accountUnavailableResponse(current) || !isPhoneChangeIdFor(requestId, current, sessionId)) return false;
      const latest = await tx.query.phoneChangeRequestsTable.findFirst({where: eq(phoneChangeRequestsTable.userId, userId), orderBy: desc(phoneChangeRequestsTable.createdAt)});
      if (latest?.id !== requestId) return false;
      await tx.update(phoneChangeRequestsTable).set({expiresAt: new Date(Date.now() + PHONE_CHANGE_TTL_SECONDS * 1000)}).where(eq(phoneChangeRequestsTable.id, requestId));
      return true;
    });
    if (!activated) return res.status(409).json({error: "Account details changed. Request a new code."});
    return res.json({success: true, requestId, expiresInSeconds: PHONE_CHANGE_TTL_SECONDS, resendAfterSeconds: PHONE_CHANGE_RESEND_SECONDS});
  } catch (error) {
    logger.error({err: error}, "account.phone-change request failed");
    return res.status(500).json({error: "Unable to request phone change."});
  }
});

router.post("/phone/verify", async (req: AuthRequest, res) => {
  const { requestId, code } = req.body ?? {};
  if (typeof requestId !== "string" || requestId.length > 110 || typeof code !== "string" || !/^\d{6}$/.test(code))
    return res.status(400).json({error: "Enter the valid 6-digit code for your current request.", code: "OTP_INVALID"});
  const { userId, sessionId } = req.user!;
  if (!sessionId) return res.status(401).json({error: "Sign in again."});
  try {
    const outcome = await db.transaction(async tx => {
      await lockAccountSessionChanges(tx, userId);
      if (!await lockActiveSession(tx, sessionId, userId)) return {status: 401, body: {error: "Your session changed. Sign in again."}};
      const [user] = await tx.select().from(usersTable).where(eq(usersTable.id, userId)).for("update");
      if (!user || accountUnavailableResponse(user) || !isPhoneChangeIdFor(requestId, user, sessionId)) return {status: 400, body: {error: "Invalid or expired code.", code: "OTP_INVALID"}};
      const [challenge] = await tx.select().from(phoneChangeRequestsTable).where(and(eq(phoneChangeRequestsTable.id, requestId), eq(phoneChangeRequestsTable.userId, userId))).for("update");
      if (!challenge || challenge.verified || challenge.expiresAt.getTime() <= Date.now()) return {status: 400, body: {error: "Invalid or expired code.", code: "OTP_INVALID"}};
      if (challenge.attempts >= challenge.maxAttempts) return {status: 429, body: {error: "Too many incorrect attempts. Request a new code.", code: "OTP_ATTEMPT_LIMIT", attemptsRemaining: 0}};
      if (!otpHashMatches(challenge.otpCode, phoneChangeCodeHash(requestId, challenge.newPhone, code))) {
        const attempts = challenge.attempts + 1;
        await tx.update(phoneChangeRequestsTable).set({attempts}).where(eq(phoneChangeRequestsTable.id, requestId));
        const remaining = Math.max(0, challenge.maxAttempts - attempts);
        return {status: remaining ? 400 : 429, body: {error: remaining ? "Incorrect code." : "Too many incorrect attempts. Request a new code.", code: remaining ? "OTP_INCORRECT" : "OTP_ATTEMPT_LIMIT", attemptsRemaining: remaining}};
      }
      if (await tx.query.usersTable.findFirst({where: eq(usersTable.phone, challenge.newPhone), columns: {id: true}})) return {status: 409, body: {error: "This number is already registered.", code: "PHONE_IN_USE"}};
      await tx.update(phoneChangeRequestsTable).set({verified: true}).where(eq(phoneChangeRequestsTable.id, requestId));
      await tx.update(usersTable).set({phone: challenge.newPhone, updatedAt: new Date()}).where(eq(usersTable.id, userId));
      const revoked = await revokeAccountSessionsInTransaction(tx, userId, "phone_changed");
      return {status: 200, body: {success: true, phone: challenge.newPhone, signedOut: true}, revoked};
    });
    if (outcome.revoked) disconnectSessions(outcome.revoked, "phone_changed");
    return res.status(outcome.status).json(outcome.body);
  } catch (error) {
    if (postgresFailure(error).code === "23505") return res.status(409).json({error: "This number is already registered.", code: "PHONE_IN_USE"});
    logger.error({err: error}, "account.phone-change verification failed");
    return res.status(500).json({error: "Unable to verify phone change."});
  }
});

// SERVICE add request — provider asks to be approved for a new category
router.post("/services/request", async (req: AuthRequest, res) => {
  try {
    if (req.user!.role !== "provider") return res.status(403).json({ error: "Only providers can request new services" });
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) return res.status(400).json({ error: "Invalid service request" });
    const serviceCategoryId = parsePlainText(req.body.serviceCategoryId, { min: 1, max: 160 });
    const note = parsePlainText(req.body.note ?? "", { max: 500, multiline: true });
    const rawDocuments = req.body.documents ?? [];
    if (!Array.isArray(rawDocuments) || rawDocuments.length > 10) return res.status(400).json({ error: "A maximum of 10 supporting documents is allowed" });
    if (!serviceCategoryId) return res.status(400).json({ error: "serviceCategoryId is required" });
    if (note === null) return res.status(400).json({ error: "Note must be 500 characters or fewer" });
    const documents: { type: string; url: string; label?: string }[] = [];
    for (const document of rawDocuments) {
      if (!document || typeof document !== "object" || Array.isArray(document)) return res.status(400).json({ error: "Invalid supporting document" });
      const type = parsePlainText(document.type, { min: 1, max: 120 });
      const label = parsePlainText(document.label ?? "", { max: 160 });
      if (!type || label === null || typeof document.url !== "string" || document.url.length > 2048) return res.status(400).json({ error: "Invalid supporting document" });
      const url = normalizeStoredObjectPath(document.url);
      // Replaces isOwnedUploadObjectPath(url, req.user!.userId, ["private"]) with owner + clean-scan enforcement.
      if (!(await isCleanOwnedUploadObjectPath(url, req.user!.userId, ["private"]))) {
        return res.status(400).json({ error: "Service-request documents must be uploaded through your private Athoo storage and pass security scanning before use" });
      }
      documents.push({ type, url, ...(label ? { label } : {}) });
    }
    const result = await db.transaction(async (tx) => {
      const provider = await lockProviderApproval(tx, req.user!.userId);
      if (!provider || provider.verificationStatus !== "approved" || provider.isBlocked || provider.isDeactivated || (provider.accountStatus ?? "active") !== "active") {
        return { status: 403, body: { error: "Only active, approved providers can request new services" } } as const;
      }
      const category = await tx.query.serviceCategoriesTable.findFirst({ where: eq(serviceCategoriesTable.id, serviceCategoryId) });
      if (!category || category.isActive === false) return { status: 404, body: { error: "Active service category not found" } } as const;
      if ((provider.services || []).includes(category.slug)) return { status: 409, body: { error: "Service is already approved on your profile" } } as const;
      const pending = await tx.query.serviceAddRequestsTable.findFirst({
        where: and(eq(serviceAddRequestsTable.providerId, provider.id), eq(serviceAddRequestsTable.serviceCategoryId, category.id), eq(serviceAddRequestsTable.status, "pending")),
      });
      if (pending) return { status: 409, body: { error: "A request for this service is already pending", request: pending } } as const;
      const newId = id();
      await tx.insert(serviceAddRequestsTable).values({
        id: newId, providerId: provider.id, serviceCategoryId: category.id,
        serviceName: category.name, documents, note: note || null, status: "pending",
      });
      const notification = await persistAdminNotification(tx, {
        title: "New service add request",
        message: `${provider.name} requested to add "${category.name}"`,
        type: "service_request",
        link: `/admin/requests?tab=services&status=pending&focus=${newId}`,
      });
      return { status: 201, body: { requestId: newId }, notification } as const;
    });
    if ("notification" in result) publishAdminNotification(result.notification);
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (["55P03", "40P01"].includes(postgresFailure(e).code)) return res.status(503).set("Retry-After", "2").json({ error: "Service requests are busy. Please try again.", code: "APPROVAL_BUSY" });
    logger.error({ err: e }, "account.service-request error");
    return res.status(500).json({ error: "Failed to submit request" });
  }
});

router.get("/services/requests", async (req: AuthRequest, res) => {
  const rows = await db
    .select()
    .from(serviceAddRequestsTable)
    .where(eq(serviceAddRequestsTable.providerId, req.user!.userId))
    .orderBy(desc(serviceAddRequestsTable.createdAt));
  return res.json({ requests: rows });
});

// ADMIN sub-router — service add request review + deletion request management
const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

adminRouter.get("/service-requests", requirePermission("providers.read"), async (req, res) => {
  const status = String(req.query.status ?? "");
  const where = status ? eq(serviceAddRequestsTable.status, status) : undefined;
  const rows = await db
    .select({
      id: serviceAddRequestsTable.id,
      providerId: serviceAddRequestsTable.providerId,
      providerName: usersTable.name,
      providerPhone: usersTable.phone,
      serviceCategoryId: serviceAddRequestsTable.serviceCategoryId,
      serviceName: serviceAddRequestsTable.serviceName,
      documents: serviceAddRequestsTable.documents,
      note: serviceAddRequestsTable.note,
      status: serviceAddRequestsTable.status,
      createdAt: serviceAddRequestsTable.createdAt,
    })
    .from(serviceAddRequestsTable)
    .leftJoin(usersTable, eq(serviceAddRequestsTable.providerId, usersTable.id))
    .where(where as any)
    .orderBy(desc(serviceAddRequestsTable.createdAt))
    .limit(200);
  return res.json({ requests: rows });
});

adminRouter.post("/service-requests/:id/approve", requirePermission("providers.write"), async (req: AuthRequest, res) => {
  try {
    const reqRow = await db.query.serviceAddRequestsTable.findFirst({ where: eq(serviceAddRequestsTable.id, req.params.id) });
    if (!reqRow) return res.status(404).json({ error: "Request not found" });
    if (reqRow.status !== "pending") return res.status(409).json({ error: "Request has already been reviewed" });
    const admin = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    const approved = await db.transaction(async (tx) => {
      const provider = await lockProviderApproval(tx, reqRow.providerId);
      if (!provider) return { ok: false, error: "Provider not found", status: 404 } as const;
      const category = reqRow.serviceCategoryId
        ? await tx.query.serviceCategoriesTable.findFirst({ where: eq(serviceCategoriesTable.id, reqRow.serviceCategoryId) })
        : null;
      if (!category || category.isActive === false) return { ok: false, error: "Service category is no longer active", status: 409 } as const;
      const [changed] = await tx.update(serviceAddRequestsTable).set({
        status: "approved", reviewedBy: req.user!.userId, reviewedAt: new Date(), updatedAt: new Date(),
      }).where(and(eq(serviceAddRequestsTable.id, reqRow.id), eq(serviceAddRequestsTable.status, "pending"))).returning();
      if (!changed) return { ok: false, error: "Request was processed by another action", status: 409 } as const;
      const services = Array.from(new Set([...(provider.services || []), category.slug]));
      await tx.update(usersTable).set({ services, updatedAt: new Date() }).where(eq(usersTable.id, provider.id));
      await tx.insert(auditLogTable).values({
        id: id(), adminId: req.user!.userId, adminName: admin?.name || "Admin", adminRole: admin?.adminRole || null,
        action: "provider_service.approved", target: "service_add_request", targetId: reqRow.id,
        details: { providerId: provider.id, categoryId: category.id, categorySlug: category.slug }, ip: req.ip || null,
      });
      return { ok: true, provider, category, services } as const;
    });
    if (!approved.ok) return res.status(approved.status).json({ error: approved.error });
    const { provider, category, services } = approved;
    const profileUpdatePayload = {
      resource: "providers",
      action: "service_approved",
      providerId: provider.id,
      services,
    };
    emitToRole("customer", "admin:event", profileUpdatePayload);
    emitToUser(provider.id, "admin:event", profileUpdatePayload);
    notifyUser({
      userId: provider.id,
      title: "Service approved",
      body: `Your request to add "${category.name}" has been approved.`,
      type: "system",
      link: "/provider/profile",
      data: { requestId: reqRow?.id, serviceId: category.id },
    }).catch(() => undefined);
    return res.json({ success: true });
  } catch (e) {
    if (["55P03", "40P01"].includes(postgresFailure(e).code)) return res.status(503).set("Retry-After", "2").json({ error: "Service requests are busy. Please try again.", code: "APPROVAL_BUSY" });
    logger.error({ err: e }, "account.service-approve error");
    return res.status(500).json({ error: "Failed to approve" });
  }
});

adminRouter.post("/service-requests/:id/reject", requirePermission("providers.write"), async (req: AuthRequest, res) => {
  try {
    const reason = parsePlainText(req.body?.reason ?? "", { max: 500, multiline: true });
    if (reason === null) return res.status(400).json({ error: "Reason must be 500 characters or fewer" });
    if (reason.length < 3) return res.status(400).json({ error: "A rejection reason is required" });
    const reqRow = await db.query.serviceAddRequestsTable.findFirst({ where: eq(serviceAddRequestsTable.id, req.params.id) });
    if (!reqRow) return res.status(404).json({ error: "Request not found" });
    if (reqRow.status !== "pending") return res.status(409).json({ error: "Request has already been reviewed" });
    const admin = await db.query.usersTable.findFirst({ where: eq(usersTable.id, req.user!.userId) });
    const rejected = await db.transaction(async (tx) => {
      const [changed] = await tx.update(serviceAddRequestsTable).set({
        status: "rejected", rejectionNote: reason, reviewedBy: req.user!.userId,
        reviewedAt: new Date(), updatedAt: new Date(),
      }).where(and(eq(serviceAddRequestsTable.id, reqRow.id), eq(serviceAddRequestsTable.status, "pending"))).returning();
      if (!changed) return null;
      await tx.insert(auditLogTable).values({
        id: id(), adminId: req.user!.userId, adminName: admin?.name || "Admin", adminRole: admin?.adminRole || null,
        action: "provider_service.rejected", target: "service_add_request", targetId: reqRow.id,
        details: { providerId: reqRow.providerId, categoryId: reqRow.serviceCategoryId, reason }, ip: req.ip || null,
      });
      return changed;
    });
    if (!rejected) return res.status(409).json({ error: "Request was processed by another action" });
    emitToUser(reqRow.providerId, "admin:event", {
      resource: "providers",
      action: "service_rejected",
      providerId: reqRow.providerId,
      requestId: reqRow.id,
    });
    notifyUser({
      userId: reqRow.providerId,
      title: "Service request rejected",
      body: reason,
      type: "system",
      link: "/provider/profile",
      data: { requestId: reqRow.id },
    }).catch(() => undefined);
    return res.json({ success: true });
  } catch (e) {
    logger.error({ err: e }, "account.service-reject error");
    return res.status(500).json({ error: "Failed to reject" });
  }
});

adminRouter.get("/deletion-requests", requirePermission("users.read"), async (req, res) => {
  const status = String(req.query.status ?? "pending");
  const rows = await db
    .select({
      id: accountDeletionRequestsTable.id,
      userId: accountDeletionRequestsTable.userId,
      userName: usersTable.name,
      userPhone: usersTable.phone,
      reason: accountDeletionRequestsTable.reason,
      scheduledDeleteAt: accountDeletionRequestsTable.scheduledDeleteAt,
      status: accountDeletionRequestsTable.status,
      createdAt: accountDeletionRequestsTable.createdAt,
    })
    .from(accountDeletionRequestsTable)
    .leftJoin(usersTable, eq(accountDeletionRequestsTable.userId, usersTable.id))
    .where(eq(accountDeletionRequestsTable.status, status))
    .orderBy(desc(accountDeletionRequestsTable.createdAt));
  return res.json({ requests: rows });
});

adminRouter.post("/deletion-requests/:id/cancel", requirePermission("users.write"), async (req: AuthRequest, res) => {
  const r = await db.query.accountDeletionRequestsTable.findFirst({
    where: eq(accountDeletionRequestsTable.id, req.params.id),
  });
  if (!r) return res.status(404).json({ error: "Request not found" });
  await db
    .update(accountDeletionRequestsTable)
    .set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() })
    .where(eq(accountDeletionRequestsTable.id, r.id));
  await db
    .update(usersTable)
    .set({
      accountStatus: "active",
      deletionScheduledAt: null,
      isDeactivated: false,
      updatedAt: new Date(),
    })
    .where(eq(usersTable.id, r.userId));
  return res.json({ success: true });
});

export { adminRouter as accountAdminRouter };
export default router;
