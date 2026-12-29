import { persistAdminNotification, publishAdminNotification } from "../lib/adminNotifications";
import { cleanPhone, validPasswordLogin } from "../lib/authAdmission";
import { adminMfaPolicy, matchAdminTotpStep } from "../lib/adminMfa";
import { boundedWholeAmount, MAX_HOURLY_OFFER_PKR } from "../domain/bookingAmounts";
import { parsePlainText } from "../lib/contentSecurity";
import { UPLOADED_IMAGE_TYPES } from "../lib/uploadContentPolicy";
import { Router, type Response } from "express";
import { logger } from "../lib/logger";
import { db } from "@workspace/db";
import { usersTable, otpsTable, loginHistoryTable, adminBlacklistTable, emailPreferencesTable, pushTokensTable } from "@workspace/db/schema";
import { eq, and, or, desc, sql, ne, isNull, lte } from "drizzle-orm";
import { isCommissionRestricted } from "../domain/commissionDeadline";
import { signAccessToken, signPurposeToken, verifyToken, requireAuth, requireAuthAllowCommissionRecovery, type AuthRequest } from "../middlewares/auth";
import { createSession, SessionCredentialsChangedError, rotateSession, lockActiveSession, logoutSession, revokeAllUserSessions, normalizeSessionDeviceId } from "../lib/session";
import { getPlatformSettings, toPublicProvider } from "../lib/admin";
import { LEGAL_VERSION } from "../lib/legal";
import { normalizeStoredObjectPath } from "../lib/storageSecurity";
import { isCleanOwnedUploadObjectPath } from "../lib/verifiedUploads";
import { cleanupReplacedOwnedMedia } from "../lib/mediaLifecycle";
// Rate limiting is handled globally by express-rate-limit in app.ts
import * as bcrypt from "bcryptjs";
import crypto from "crypto";
import { accountUnavailableResponse, cleanOtpPurpose, otpHashMatches, OTP_TTL_SECONDS, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_SECONDS, type OtpPurpose } from "../lib/authOtpPolicy";
import { hasSeenDevice, normalizeEmailAddress, queueNewDeviceEmail, queuePasswordChangedEmail, queueWelcomeEmail, sendEmailChallenge, verifyEmailChallenge } from "../lib/emailAuth";
import { commitPasswordReset } from "../lib/passwordReset";
import { sealResetChallenge, openResetChallenge, isSealedResetChallenge, GENERIC_RESET_CODE_ERROR, GENERIC_PASSWORD_LOGIN_ERROR } from "../lib/resetChallenge";
import { disconnectUserSessions } from "../lib/sessionConnections";
import { reserveAuthenticationOtp } from "../lib/otpReservation";
import { deliverAuthenticationOtp } from "../lib/otpDelivery";
import { recordUserActivity } from "../lib/inactivityLifecycle";
import { recordUserEvent } from "../lib/userAudit";
import { dateOnly, validateDocumentValidity } from "../lib/documentValidity";
import { publicUserId } from "../lib/publicIds";

const router = Router();

// A valid cost-10 bcrypt hash used only to equalize failed password work.
const DUMMY_PASSWORD_LOGIN_HASH = "$2b$10$TqZe.5UOKnsMu0HC7uvkLeRs6hcMVKlRMKXbePsDMPB5MAIeRLROO";

function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function generateOtp(): string {
  return crypto.randomInt(1000, 10000).toString();
}

function hashOtp(phone: string, code: string, purpose: OtpPurpose): string {
  const secret = process.env.OTP_HASH_SECRET?.trim() || process.env.JWT_SECRET?.trim();
  if (!secret) throw new Error("OTP hash secret is not configured");
  return crypto.createHmac("sha256", secret).update(`${purpose}:${phone}:${code}`).digest("hex");
}

function generateId(): string {
  return crypto.randomUUID();
}

async function issueSession(user: any, req: any, passwordHash?: string) {
  return createSession(user, {
    ipAddress: req.ip ?? null,
    userAgent: req.headers?.["user-agent"] ?? null,
    deviceId: req.headers?.["x-athoo-device-id"] ?? null,
  }, undefined, passwordHash ? { passwordHash } : undefined);
}

function normalizedEmailCondition(email: string) {
  return sql`lower(trim(${usersTable.email})) = ${email}`;
}

async function findEmailLoginUser(email: string, expectedRole: "customer" | "provider") {
  const matches = await db.query.usersTable.findMany({ where: normalizedEmailCondition(email) });
  return matches.find((candidate) => candidate.role === expectedRole)
    || matches.find((candidate) => candidate.emailVerified === true)
    || matches[0]
    || null;
}

function cleanRole(role?: string): "customer" | "provider" | null {
  if (role === "customer" || role === "provider") return role;
  return null;
}

function cleanEmail(email?: string): string | null {
  if (!email) return null;
  const v = email.trim().toLowerCase();
  if (!v) return null;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

function postgresErrorCode(error: unknown): string {
  const candidate = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return String(candidate?.cause?.code || candidate?.code || "");
}

function toSafeUser<T extends Record<string, any>>(user: T | null | undefined) {
  if (!user) return null;
  const { password, expoPushToken, adminFailedLoginCount, adminLockedUntil, adminTotpLastStep, commissionReminderStage, ...safeUser } = user;
  return { ...safeUser, commissionRestricted: isCommissionRestricted(user) };
}

// Drizzle stores the OTP deadline as a UTC timestamp without time zone.
const otpIsUnexpired = sql`${otpsTable.expiresAt} > (now() AT TIME ZONE 'UTC')`;

async function isAuthIdentityBlacklisted(phone: string, email?: string | null): Promise<boolean> {
  const identityCondition = email
    ? or(eq(adminBlacklistTable.value, phone), eq(adminBlacklistTable.value, email))
    : eq(adminBlacklistTable.value, phone);
  const row = await db.query.adminBlacklistTable.findFirst({
    where: and(eq(adminBlacklistTable.isActive, true), identityCondition),
  });
  return Boolean(row);
}

async function latestOtp(phone: string, purpose: OtpPurpose, role?: "customer" | "provider" | null) {
  return db.query.otpsTable.findFirst({
    where: and(
      eq(otpsTable.phone, phone),
      eq(otpsTable.purpose, purpose),
      role ? eq(otpsTable.role, role) : undefined,
    ),
    orderBy: desc(otpsTable.createdAt),
  });
}

router.post("/purpose-token", requireAuth, async (req: AuthRequest, res: Response) => {
  const purpose = String(req.body?.purpose || "");
  if (!new Set(["realtime", "object-read"]).has(purpose)) return res.status(400).json({ error: "Unsupported token purpose" });
  const token = signPurposeToken({ userId: req.user!.userId, role: req.user!.role, sessionId: req.user!.sessionId, purpose, deviceId: normalizeSessionDeviceId(req.headers["x-athoo-device-id"]) ?? undefined, adminRole: req.user!.adminRole, adminPermissions: req.user!.adminPermissions }, "2m");
  return res.json({ token, expiresInSeconds: 120 });
});

router.post("/send-otp", async (req, res) => {
  try {
    const { phone, email, purpose: rawPurpose, role: rawRole } = req.body as {
      phone?: string;
      email?: string;
      purpose?: string;
      role?: string;
    };

    if (!phone) {
      return res.status(400).json({ error: "Valid phone number required", code: "INVALID_PHONE" });
    }

    const purpose = cleanOtpPurpose(rawPurpose);
    if (!purpose || purpose === "password_reset") {
      return res.status(400).json({ error: "OTP purpose must be login or registration", code: "INVALID_OTP_PURPOSE" });
    }

    const normalizedPhone = cleanPhone(phone);
    if (!normalizedPhone) {
      return res.status(400).json({ error: "Enter a valid Pakistani mobile number, for example 03001234567.", code: "INVALID_PHONE" });
    }
    const normalizedEmail = cleanEmail(email);
    if (email && !normalizedEmail) {
      return res.status(400).json({ error: "Enter a valid email address or leave the email field empty.", code: "INVALID_EMAIL" });
    }
    const expectedRole = cleanRole(rawRole);
    if (!expectedRole) {
      return res.status(400).json({ error: "Select Customer or Provider before requesting an OTP.", code: "ROLE_REQUIRED" });
    }

    const existingUser = await db.query.usersTable.findFirst({
      where: eq(usersTable.phone, normalizedPhone),
    });

    if (purpose === "login") {
      const unavailable = accountUnavailableResponse(existingUser, expectedRole);
      if (unavailable) return res.status(unavailable.status).json({ error: unavailable.error, code: unavailable.code });
      if (await isAuthIdentityBlacklisted(normalizedPhone, existingUser?.email)) {
        return res.status(403).json({ error: "This account is suspended. Please contact Athoo Support.", code: "ACCOUNT_SUSPENDED" });
      }
    } else {
      if (existingUser) {
        const actualRole = existingUser.role === "provider" ? "provider" : "customer";
        return res.status(409).json({
          error: `This phone number is already registered as a ${actualRole}. Please sign in instead.`,
          code: "ACCOUNT_ALREADY_EXISTS",
          existingRole: actualRole,
        });
      }
      if (await isAuthIdentityBlacklisted(normalizedPhone, normalizedEmail)) {
        return res.status(403).json({ error: "Registration is not permitted for this account. Please contact Athoo Support.", code: "REGISTRATION_BLOCKED" });
      }
    }

    const code = generateOtp();
    const otpId = generateId();
    let reservation;
    try {
      reservation = await reserveAuthenticationOtp({
        id: otpId,
        phone: normalizedPhone,
        purpose,
        role: expectedRole,
        codeHash: hashOtp(normalizedPhone, code, purpose),
        ttlSeconds: OTP_TTL_SECONDS,
        cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } catch (error) {
      if (postgresErrorCode(error) === "23505") {
        return res.status(429).json({
          error: "A verification code was just requested. Please wait before requesting another code.",
          code: "OTP_REQUEST_IN_PROGRESS",
          retryAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
        });
      }
      throw error;
    }
    if (!reservation.ok) {
      return res.status(429).json({
        error: `Please wait ${reservation.retryAfterSeconds} seconds before requesting another code.`,
        code: "OTP_RESEND_COOLDOWN",
        retryAfterSeconds: reservation.retryAfterSeconds,
      });
    }
    const { expiresAt } = reservation;

    logger.info({ otpId, purpose, role: expectedRole }, "authentication OTP persisted");

    const isDev = process.env.NODE_ENV === "development" && process.env.ALLOW_DEV_OTP_RESPONSE === "true";

    const targetEmail = purpose === "login"
      ? existingUser?.emailVerified ? existingUser.email : null
      : null;
    const otpDelivery = await deliverAuthenticationOtp({
      otpId,
      phone: normalizedPhone,
      code,
      purpose,
      role: expectedRole,
      expiresMinutes: Math.ceil(OTP_TTL_SECONDS / 60),
      email: targetEmail,
      userId: existingUser?.id || null,
      userName: existingUser?.name || null,
    });

    const { whatsappSent, emailSent, smsSent } = otpDelivery;
    const delivered = otpDelivery.delivered || isDev;
    const deliveryChannel = isDev && !otpDelivery.delivered
      ? "development"
      : otpDelivery.deliveryChannel;

    if (!delivered) {
      await db.update(otpsTable).set({
        used: true,
        invalidatedReason: "delivery_failed",
      }).where(eq(otpsTable.id, otpId));
      logger.warn({ otpId, purpose, hasEmail: Boolean(targetEmail) }, "OTP delivery failed");
      return res.status(503).json({
        error: "Verification code delivery is temporarily unavailable. Please try again shortly.",
        code: "OTP_DELIVERY_UNAVAILABLE",
      });
    }

    await db.update(otpsTable).set({
      deliveryChannel,
      deliveredAt: new Date(),
    }).where(eq(otpsTable.id, otpId));

    logger.info({
      otpId,
      purpose,
      role: expectedRole,
      deliveryChannel,
      expiresAt,
    }, "authentication OTP delivered");

    const message = otpDelivery.delivered
      ? otpDelivery.message
      : "Verification code generated for local development.";

    return res.json({
      success: true,
      purpose,
      expiresInSeconds: OTP_TTL_SECONDS,
      resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      emailSent,
      whatsappSent,
      smsSent,
      deliveryChannels: otpDelivery.deliveredChannels,
      message,
      ...(isDev ? { code } : {}),
    });
  } catch (e) {
    logger.error({ err: e }, "send-otp error");
    return res.status(500).json({ error: "We could not send the verification code. Please try again.", code: "OTP_SEND_FAILED" });
  }
});

router.post("/verify-otp", async (req, res) => {
  try {
    const { phone, code, purpose: rawPurpose, role: rawRole } = req.body as {
      phone?: string;
      code?: string;
      purpose?: string;
      role?: string;
    };

    if (typeof phone !== "string" || !phone || typeof code !== "string" || !/^\d{4}$/.test(code.trim())) {
      return res.status(400).json({ error: "Phone and a four-digit OTP are required", code: "OTP_REQUIRED" });
    }

    const purpose = cleanOtpPurpose(rawPurpose);
    if (!purpose || purpose === "password_reset") {
      return res.status(400).json({ error: "OTP purpose must be login or registration", code: "INVALID_OTP_PURPOSE" });
    }
    const expectedRole = cleanRole(rawRole);
    if (!expectedRole) {
      return res.status(400).json({ error: "Select Customer or Provider before verifying an OTP.", code: "ROLE_REQUIRED" });
    }

    const normalizedPhone = cleanPhone(phone);
    if (!normalizedPhone) {
      return res.status(400).json({ error: "Enter a valid Pakistani mobile number.", code: "INVALID_PHONE" });
    }
    const otp = await latestOtp(normalizedPhone, purpose, expectedRole);
    if (otp?.used && otp.invalidatedReason === "attempt_limit") {
      return res.status(429).json({ error: "Too many incorrect attempts. Please request a new code.", code: "OTP_ATTEMPT_LIMIT" });
    }
    if (!otp || otp.used) {
      return res.status(400).json({ error: "The verification code is invalid or has already been used.", code: "OTP_INVALID" });
    }

    if (new Date(otp.expiresAt).getTime() <= Date.now()) {
      await db.update(otpsTable).set({ used: true, invalidatedReason: "expired" }).where(and(eq(otpsTable.id, otp.id), eq(otpsTable.used, false)));
      return res.status(400).json({ error: "The verification code has expired. Please request a new code.", code: "OTP_EXPIRED" });
    }

    if ((otp.attempts || 0) >= (otp.maxAttempts || OTP_MAX_ATTEMPTS)) {
      await db.update(otpsTable).set({ used: true, invalidatedReason: "attempt_limit" }).where(eq(otpsTable.id, otp.id));
      return res.status(429).json({ error: "Too many incorrect attempts. Please request a new code.", code: "OTP_ATTEMPT_LIMIT" });
    }

    const validCode = otpHashMatches(otp.code, hashOtp(normalizedPhone, code.trim(), purpose));
    if (!validCode) {
      const nextAttempts = sql<number>`coalesce(${otpsTable.attempts}, 0) + 1`;
      const limit = sql<number>`coalesce(nullif(${otpsTable.maxAttempts}, 0), ${OTP_MAX_ATTEMPTS})`;
      const [updated] = await db.update(otpsTable).set({
        attempts: nextAttempts,
        used: sql<boolean>`${nextAttempts} >= ${limit}`,
        invalidatedReason: sql<string | null>`case when ${nextAttempts} >= ${limit} then 'attempt_limit' else ${otpsTable.invalidatedReason} end`,
      }).where(and(eq(otpsTable.id, otp.id), eq(otpsTable.used, false), otpIsUnexpired, sql`coalesce(${otpsTable.attempts}, 0) < ${limit}`)).returning({ attempts: otpsTable.attempts, used: otpsTable.used });
      if (!updated) return res.status(400).json({ error: "Invalid or expired OTP", code: "OTP_INVALID" });
      const attempts = updated.attempts || 0;
      const exhausted = updated.used;
      return res.status(exhausted ? 429 : 400).json({
        error: exhausted ? "Too many incorrect attempts. Please request a new code." : "The verification code is incorrect.",
        code: exhausted ? "OTP_ATTEMPT_LIMIT" : "OTP_INCORRECT",
        attemptsRemaining: Math.max(0, (otp.maxAttempts || OTP_MAX_ATTEMPTS) - attempts),
      });
    }

    const [consumed] = await db.update(otpsTable).set({ used: true, invalidatedReason: "verified" }).where(and(
      eq(otpsTable.id, otp.id), eq(otpsTable.used, false),
      otpIsUnexpired,
      sql`coalesce(${otpsTable.attempts}, 0) < coalesce(nullif(${otpsTable.maxAttempts}, 0), ${OTP_MAX_ATTEMPTS})`,
    )).returning({ id: otpsTable.id });
    if (!consumed) return res.status(400).json({ error: "Invalid or expired OTP", code: "OTP_INVALID" });

    if (purpose === "registration") {
      const existingUser = await db.query.usersTable.findFirst({ where: eq(usersTable.phone, normalizedPhone) });
      if (existingUser) {
        return res.status(409).json({
          error: "This phone number is already registered. Please sign in instead.",
          code: "ACCOUNT_ALREADY_EXISTS",
          existingRole: existingUser.role,
        });
      }
      const registrationToken = signPurposeToken({
        userId: `registration:${normalizedPhone}`,
        role: expectedRole,
        purpose: "registration_verified",
      }, "15m");
      return res.json({ success: true, purpose, registrationToken, isNewUser: true, user: null });
    }

    const user = await db.query.usersTable.findFirst({ where: eq(usersTable.phone, normalizedPhone) });
    const unavailable = accountUnavailableResponse(user, expectedRole);
    if (unavailable) return res.status(unavailable.status).json({ error: unavailable.error, code: unavailable.code });
    if (!user) return res.status(404).json({ error: "No active Athoo account was found with this phone number.", code: "ACCOUNT_NOT_FOUND" });
    if (await isAuthIdentityBlacklisted(normalizedPhone, user.email)) {
      return res.status(403).json({ error: "This account is suspended. Please contact Athoo Support.", code: "ACCOUNT_SUSPENDED" });
    }

    const userAgent = String(req.headers["user-agent"] || "");
    const deviceId = String(req.headers["x-athoo-device-id"] || "").trim().toLowerCase();
    const [seenDevice] = await Promise.all([
      hasSeenDevice(user.id, deviceId, userAgent),
      recordUserActivity(user, true),
    ]);
    const session = await issueSession(user, req);
    db.insert(loginHistoryTable).values({
      id: generateId(),
      userId: user.id,
      phone: user.phone,
      email: user.email,
      role: user.role,
      method: "otp",
      success: true,
      ipAddress: req.ip,
      userAgent: userAgent || null,
      deviceId: deviceId || null,
    }).catch(() => {});
    if (!seenDevice) void queueNewDeviceEmail(user, { device: userAgent, deviceId, ip: req.ip }).catch(() => undefined);

    return res.json({
      success: true,
      purpose,
      token: session.token,
      refreshToken: session.refreshToken,
      expiresInSeconds: session.expiresInSeconds,
      replacedSessionCount: session.replacedSessionCount,
      singleDeviceEnforced: session.singleDeviceEnforced,
      user: toSafeUser(user),
      isNewUser: false,
    });
  } catch (e) {
    logger.error({ err: e }, "verify-otp error");
    return res.status(500).json({ error: "We could not verify the code. Please request a new code and try again.", code: "OTP_VERIFY_FAILED" });
  }
});


router.post("/email/send-otp", async (req, res) => {
  try {
    const email = normalizeEmailAddress(req.body?.email);
    const expectedRole = cleanRole(req.body?.role);
    if (!email) return res.status(400).json({ error: "Enter a valid email address.", code: "INVALID_EMAIL" });
    if (!expectedRole) return res.status(400).json({ error: "Select Customer or Provider before requesting an email code.", code: "ROLE_REQUIRED" });

    const user = await findEmailLoginUser(email, expectedRole);
    const unavailable = accountUnavailableResponse(user, expectedRole);
    if (unavailable) return res.status(unavailable.status).json({ error: unavailable.error, code: unavailable.code });
    if (!user) return res.status(404).json({ error: "No active Athoo account was found with this email address.", code: "ACCOUNT_NOT_FOUND" });
    if (await isAuthIdentityBlacklisted(user.phone, email)) {
      return res.status(403).json({ error: "This account is suspended. Please contact Athoo Support.", code: "ACCOUNT_SUSPENDED" });
    }
    if (!user.emailVerified) {
      return res.status(403).json({ error: "Verify this email from your Athoo profile before using email OTP login.", code: "EMAIL_NOT_VERIFIED" });
    }

    const result = await sendEmailChallenge({ userId: user.id, email, name: user.name, role: expectedRole, purpose: "login" });
    if (!result.success) {
      const status = result.errorCode === "EMAIL_OTP_RESEND_COOLDOWN" ? 429 : 503;
      return res.status(status).json({
        error: result.errorCode === "EMAIL_OTP_RESEND_COOLDOWN"
          ? `Please wait ${result.resendAfterSeconds} seconds before requesting another email code.`
          : "The sign-in email could not be delivered. Please try another login method or contact support.",
        code: result.errorCode,
        retryAfterSeconds: result.resendAfterSeconds,
      });
    }
    const maskedEmail = email.replace(/^(.{1,2}).*(@.*)$/, "$1***$2");
    return res.json({
      success: true,
      maskedEmail,
      expiresInSeconds: result.expiresInSeconds,
      resendAfterSeconds: result.resendAfterSeconds,
      message: `Sign-in code sent to ${maskedEmail}.`,
      ...(result.code ? { code: result.code } : {}),
    });
  } catch (error) {
    logger.error({ err: error }, "email login OTP send failed");
    return res.status(500).json({ error: "We could not send the email sign-in code.", code: "EMAIL_OTP_SEND_FAILED" });
  }
});

router.post("/email/verification/send", async (req, res) => {
  try {
    const email = normalizeEmailAddress(req.body?.email);
    const expectedRole = cleanRole(req.body?.role);

    if (!email) {
      return res.status(400).json({
        error: "Enter a valid email address.",
        code: "INVALID_EMAIL",
      });
    }

    if (!expectedRole) {
      return res.status(400).json({
        error: "Select Customer or Provider before verifying your email.",
        code: "ROLE_REQUIRED",
      });
    }

    const user = await findEmailLoginUser(email, expectedRole);
    const unavailable = accountUnavailableResponse(user, expectedRole);

    if (unavailable) {
      return res.status(unavailable.status).json({
        error: unavailable.error,
        code: unavailable.code,
      });
    }

    if (!user) {
      return res.status(404).json({
        error: "No active Athoo account was found with this email address.",
        code: "ACCOUNT_NOT_FOUND",
      });
    }

    if (await isAuthIdentityBlacklisted(user.phone, email)) {
      return res.status(403).json({
        error: "This account is suspended. Please contact Athoo Support.",
        code: "ACCOUNT_SUSPENDED",
      });
    }

    if (user.emailVerified) {
      return res.json({
        success: true,
        alreadyVerified: true,
      });
    }

    const existingVerifiedOwner = await db.query.usersTable.findFirst({
      where: and(
        normalizedEmailCondition(email),
        eq(usersTable.emailVerified, true),
      ),
    });

    if (existingVerifiedOwner && existingVerifiedOwner.id !== user.id) {
      return res.status(409).json({
        error: "This email address is already verified on another account.",
        code: "EMAIL_IN_USE",
      });
    }

    const result = await sendEmailChallenge({
      userId: user.id,
      email,
      name: user.name,
      role: expectedRole,
      purpose: "verify_email",
    });

    if (!result.success) {
      const status =
        result.errorCode === "EMAIL_OTP_RESEND_COOLDOWN" ? 429 : 503;

      return res.status(status).json({
        error:
          result.errorCode === "EMAIL_OTP_RESEND_COOLDOWN"
            ? "Please wait " +
              result.resendAfterSeconds +
              " seconds before requesting another email code."
            : "The verification email could not be delivered. Please try again shortly.",
        code: result.errorCode,
        retryAfterSeconds: result.resendAfterSeconds,
      });
    }

    const maskedEmail = email.replace(/^(.{1,2}).*(@.*)$/, "$1***$2");

    return res.json({
      success: true,
      maskedEmail,
      expiresInSeconds: result.expiresInSeconds,
      resendAfterSeconds: result.resendAfterSeconds,
      ...(result.code ? { code: result.code } : {}),
    });
  } catch (error) {
    logger.error({ err: error }, "public email verification send failed");

    return res.status(500).json({
      error: "We could not send the email verification code.",
      code: "EMAIL_VERIFICATION_SEND_FAILED",
    });
  }
});

router.post("/email/verification/verify", async (req, res) => {
  try {
    const email = normalizeEmailAddress(req.body?.email);
    const expectedRole = cleanRole(req.body?.role);
    const code = String(req.body?.code || "").trim();

    if (!email || !/^\d{6}$/.test(code)) {
      return res.status(400).json({
        error: "Email and a valid 6-digit code are required.",
        code: "EMAIL_VERIFICATION_REQUIRED",
      });
    }

    if (!expectedRole) {
      return res.status(400).json({
        error: "Select Customer or Provider before verifying your email.",
        code: "ROLE_REQUIRED",
      });
    }

    const user = await findEmailLoginUser(email, expectedRole);
    const unavailable = accountUnavailableResponse(user, expectedRole);

    if (unavailable) {
      return res.status(unavailable.status).json({
        error: unavailable.error,
        code: unavailable.code,
      });
    }

    if (!user) {
      return res.status(404).json({
        error: "No active Athoo account was found with this email address.",
        code: "ACCOUNT_NOT_FOUND",
      });
    }

    if (await isAuthIdentityBlacklisted(user.phone, email)) {
      return res.status(403).json({
        error: "This account is suspended. Please contact Athoo Support.",
        code: "ACCOUNT_SUSPENDED",
      });
    }

    if (user.emailVerified) {
      return res.json({
        success: true,
        alreadyVerified: true,
      });
    }

    const existingVerifiedOwner = await db.query.usersTable.findFirst({
      where: and(
        normalizedEmailCondition(email),
        eq(usersTable.emailVerified, true),
      ),
    });

    if (existingVerifiedOwner && existingVerifiedOwner.id !== user.id) {
      return res.status(409).json({
        error: "This email address is already verified on another account.",
        code: "EMAIL_IN_USE",
      });
    }

    const verified = await verifyEmailChallenge({
      userId: user.id,
      email,
      purpose: "verify_email",
      code,
      role: expectedRole,
    });

    if (!verified.success) {
      const status =
        verified.code === "EMAIL_OTP_ATTEMPT_LIMIT" ? 429 : 400;

      return res.status(status).json({
        error:
          verified.code === "EMAIL_OTP_EXPIRED"
            ? "The email verification code has expired. Request a new code."
            : verified.code === "EMAIL_OTP_ATTEMPT_LIMIT"
              ? "Too many incorrect attempts. Request a new code."
              : "The email verification code is incorrect.",
        code: verified.code,
        attemptsRemaining: verified.attemptsRemaining,
      });
    }

    try {
      await db
        .update(usersTable)
        .set({
          emailVerified: true,
          updatedAt: new Date(),
        })
        .where(eq(usersTable.id, user.id));
    } catch (error) {
      if (postgresErrorCode(error) === "23505") {
        return res.status(409).json({
          error: "This email address is already verified on another account.",
          code: "EMAIL_IN_USE",
        });
      }

      throw error;
    }

    // Verification proves ownership of the mailbox only.
    // A normal password/OTP login is still required to create a session.
    return res.json({
      success: true,
    });
  } catch (error) {
    logger.error({ err: error }, "public email verification failed");

    return res.status(500).json({
      error: "We could not verify the email address.",
      code: "EMAIL_VERIFICATION_FAILED",
    });
  }
});

router.post("/email/verify-otp", async (req, res) => {
  try {
    const email = normalizeEmailAddress(req.body?.email);
    const expectedRole = cleanRole(req.body?.role);
    const code = String(req.body?.code || "").trim();
    if (!email || !/^\d{6}$/.test(code)) return res.status(400).json({ error: "Email and a valid 6-digit code are required.", code: "EMAIL_OTP_REQUIRED" });
    if (!expectedRole) return res.status(400).json({ error: "Select Customer or Provider before verifying the email code.", code: "ROLE_REQUIRED" });

    const user = await findEmailLoginUser(email, expectedRole);
    const unavailable = accountUnavailableResponse(user, expectedRole);
    if (unavailable) return res.status(unavailable.status).json({ error: unavailable.error, code: unavailable.code });
    if (!user) return res.status(404).json({ error: "No active Athoo account was found with this email address.", code: "ACCOUNT_NOT_FOUND" });
    if (!user.emailVerified) return res.status(403).json({ error: "This email is not verified.", code: "EMAIL_NOT_VERIFIED" });
    if (await isAuthIdentityBlacklisted(user.phone, email)) {
      return res.status(403).json({ error: "This account is suspended. Please contact Athoo Support.", code: "ACCOUNT_SUSPENDED" });
    }

    const verified = await verifyEmailChallenge({ userId: user.id, email, purpose: "login", code, role: expectedRole });
    if (!verified.success) {
      const status = verified.code === "EMAIL_OTP_ATTEMPT_LIMIT" ? 429 : 400;
      return res.status(status).json({
        error: verified.code === "EMAIL_OTP_EXPIRED"
          ? "The email sign-in code has expired. Request a new code."
          : verified.code === "EMAIL_OTP_ATTEMPT_LIMIT"
            ? "Too many incorrect attempts. Request a new code."
            : "The email sign-in code is incorrect.",
        code: verified.code,
        attemptsRemaining: verified.attemptsRemaining,
      });
    }

    const userAgent = String(req.headers["user-agent"] || "");
    const deviceId = String(req.headers["x-athoo-device-id"] || "").trim().toLowerCase();
    const [seenDevice] = await Promise.all([
      hasSeenDevice(user.id, deviceId, userAgent),
      recordUserActivity(user, true),
    ]);
    const session = await issueSession(user, req);
    await db.insert(loginHistoryTable).values({
      id: generateId(), userId: user.id, phone: user.phone, email: user.email, role: user.role,
      method: "email_otp", success: true, ipAddress: req.ip, userAgent: userAgent || null, deviceId: deviceId || null,
    });
    if (!seenDevice) void queueNewDeviceEmail(user, { device: userAgent, deviceId, ip: req.ip }).catch(() => undefined);

    return res.json({
      success: true,
      token: session.token,
      refreshToken: session.refreshToken,
      expiresInSeconds: session.expiresInSeconds,
      replacedSessionCount: session.replacedSessionCount,
      singleDeviceEnforced: session.singleDeviceEnforced,
      user: toSafeUser(user),
    });
  } catch (error) {
    logger.error({ err: error }, "email login OTP verification failed");
    return res.status(500).json({ error: "We could not verify the email sign-in code.", code: "EMAIL_OTP_VERIFY_FAILED" });
  }
});

router.post("/register", async (req, res) => {
  try {
    const {
      name,
      phone,
      email,
      role,
      services,
      fatherName,
      cnicNumber,
      cnicExpiry,
      cnicLifetime,
      policeIssuedAt,
      policeExpiresAt,
      experience,
      location,
      ratePerHour,
      password,
      termsAccepted,
      privacyAccepted,
      registrationToken,
    } = req.body as {
      name: string;
      phone: string;
      email?: string;
      role: string;
      services?: string[];
      fatherName?: string;
      cnicNumber?: string;
      cnicExpiry?: string;
      cnicLifetime?: boolean;
      policeIssuedAt?: string;
      policeExpiresAt?: string;
      experience?: string;
      location?: string;
      ratePerHour?: number;
      password?: string;
      termsAccepted?: boolean;
      privacyAccepted?: boolean;
      registrationToken?: string;
    };

    const displayName = parsePlainText(name, { min: 1, max: 80 });
    const phoneText = parsePlainText(phone, { min: 1, max: 32 });
    if (!displayName || !phoneText || !role) {
      res.status(400).json({ error: "Name, phone and role required" });
      return;
    }

    // v4.4 — Legal acceptance is mandatory at registration
    if (termsAccepted !== true || privacyAccepted !== true) {
      res.status(400).json({ error: "You must accept the Terms of Service and Privacy Policy to create an account." });
      return;
    }

    const normalizedPhone = cleanPhone(phoneText);
    const emailText = parsePlainText(email ?? "", { max: 254 });
    const normalizedEmail = emailText ? cleanEmail(emailText) : null;
    if (emailText === null || (emailText && !normalizedEmail)) {
      return void res.status(400).json({ error: "Enter a valid email address" });
    }
    if (password != null && (typeof password !== "string" || Buffer.byteLength(password, "utf8") > 72)) {
      return void res.status(400).json({ error: "Password must be text and at most 72 bytes" });
    }
    if (registrationToken != null && (typeof registrationToken !== "string" || registrationToken.length > 4096)) {
      return void res.status(400).json({ error: "Invalid registration token" });
    }
    const providedReferralCode = parsePlainText(req.body.referralCode ?? "", { max: 40 });
    if (providedReferralCode === null) return void res.status(400).json({ error: "Invalid referral code" });
    const normalizedRole = cleanRole(role);

    if (!normalizedPhone || normalizedPhone.length < 10) {
      res.status(400).json({ error: "Valid phone number required" });
      return;
    }

    if (!normalizedRole) {
      res.status(400).json({ error: "Role must be customer or provider" });
      return;
    }

    const verifiedRegistration = registrationToken ? verifyToken(registrationToken) : null;
    if (
      !verifiedRegistration ||
      verifiedRegistration.tokenType !== "purpose" ||
      verifiedRegistration.purpose !== "registration_verified" ||
      verifiedRegistration.role !== normalizedRole ||
      verifiedRegistration.userId !== `registration:${normalizedPhone}`
    ) {
      return res.status(403).json({
        error: "Phone verification is required before creating an account. Please request a new code.",
        code: "REGISTRATION_PHONE_NOT_VERIFIED",
      });
    }
    let normalizedCnic: string | null = null;
    let validatedCnicExpiry: string | null = null;
    let validatedCnicLifetime = false;
    let providerFatherName: string | null = null;
    let providerExperience: string | null = null;
    let providerLocation: string | null = null;
    let providerRate: number | null = null;
    let providerServices: string[] = [];
    if (normalizedRole === "provider") {
      const cnic = parsePlainText(cnicNumber, { min: 13, max: 17 });
      normalizedCnic = cnic && /^[0-9-]+$/.test(cnic) ? cnic.replace(/-/g, "") : null;
      providerFatherName = parsePlainText(fatherName, { min: 1, max: 80 });
      providerExperience = parsePlainText(experience ?? "", { max: 120 });
      providerLocation = parsePlainText(location ?? "", { max: 160 });
      providerRate = boundedWholeAmount(ratePerHour, { min: 1, max: MAX_HOURLY_OFFER_PKR });
      if (!providerFatherName || normalizedCnic?.length !== 13) {
        res.status(400).json({ error: "Provider father name and a valid 13-digit CNIC are required" });
        return;
      }
      if (!Array.isArray(services) || services.length === 0 || services.length > 50) {
        res.status(400).json({ error: "Select at least one provider service" });
        return;
      }
      const serviceNames = services.map((value) => parsePlainText(value, { min: 1, max: 120 }));
      if (serviceNames.some((value) => value === null) || providerExperience === null || providerLocation === null
          || (ratePerHour != null && ratePerHour !== 0 && providerRate === null)
          || (cnicLifetime !== undefined && typeof cnicLifetime !== "boolean")) {
        return void res.status(400).json({ error: "Check provider services, location, experience, identity and hourly rate" });
      }
      providerServices = [...new Set(serviceNames.filter((value): value is string => value !== null))];
      try {
        const cnicValidity = validateDocumentValidity({
          documentType: "cnic_front",
          expiresAt: cnicExpiry,
          expiryNotApplicable: cnicLifetime,
        });
        validateDocumentValidity({
          documentType: "police",
          issuedAt: policeIssuedAt,
          expiresAt: policeExpiresAt,
          expiryNotApplicable: false,
        });
        validatedCnicExpiry = dateOnly(cnicValidity.expiresAt);
        validatedCnicLifetime = cnicValidity.expiryNotApplicable;
      } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Valid CNIC and police verification dates are required" });
        return;
      }
      const duplicateCnic = await db.query.usersTable.findFirst({ where: eq(usersTable.cnicNumber, normalizedCnic) });
      if (duplicateCnic) {
        res.status(409).json({ error: "A provider account already exists with this CNIC" });
        return;
      }
    }

    const existingByPhone = await db.query.usersTable.findFirst({
      where: eq(usersTable.phone, normalizedPhone),
    });

    if (existingByPhone) {
      res.status(400).json({ error: "Account already exists with this phone number" });
      return;
    }

    if (normalizedEmail) {
      const existingByEmail = await db.query.usersTable.findFirst({
        where: normalizedEmailCondition(normalizedEmail),
      });

      if (existingByEmail) {
        res.status(400).json({ error: "Account already exists with this email address" });
        return;
      }
    }

    // Check admin blacklist — block phone and email if listed
    const phoneBlacklisted = await db.query.adminBlacklistTable.findFirst({
      where: and(eq(adminBlacklistTable.isActive, true), eq(adminBlacklistTable.value, normalizedPhone)),
    });
    const emailBlacklisted = normalizedEmail
      ? await db.query.adminBlacklistTable.findFirst({
          where: and(eq(adminBlacklistTable.isActive, true), eq(adminBlacklistTable.value, normalizedEmail)),
        })
      : null;

    if (phoneBlacklisted || emailBlacklisted) {
      res.status(403).json({ error: "Registration is not permitted for this account. Please contact support." });
      return;
    }

    let hashedPassword: string | null = null;

    if (typeof password === "string" && password.trim().length > 0) {
      if (password.length < 8) {
        res.status(400).json({ error: "Password must be at least 8 characters" });
        return;
      }

      hashedPassword = await bcrypt.hash(password, 10);
    }

    // Generate a unique short referral code (e.g. ATH-X4K9J2)
    const referralCode = `ATH-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

    // Handle referredBy — if a referral code was provided, look up the referrer
    let referredByUserId: string | null = null;
    if (providedReferralCode) {
      const referrer = await db.query.usersTable.findFirst({ where: eq(usersTable.referralCode, providedReferralCode.toUpperCase()) });
      if (referrer) {
        referredByUserId = referrer.id;
        // Increment referrer's count (non-fatal)
        db.update(usersTable).set({ referralCount: (referrer.referralCount || 0) + 1 }).where(eq(usersTable.id, referrer.id)).catch(() => {});
      }
    }

    // Check providerAutoApprove platform setting
    let autoApproved = false;
    if (normalizedRole === "provider") {
      try {
        const settings = await getPlatformSettings();
        autoApproved = Boolean(settings.providerAutoApprove);
      } catch {
        // Non-fatal — fall back to manual approval
      }
    }

    const newUserId = generateId();
    const newUser = {
      id: newUserId,
      publicId: publicUserId(normalizedRole, newUserId),
      name: displayName,
      phone: normalizedPhone,
      role: normalizedRole,
      email: normalizedEmail,
      services: providerServices,
      fatherName: providerFatherName,
      cnicNumber: normalizedCnic,
      cnicExpiry: normalizedRole === "provider" ? validatedCnicExpiry : null,
      cnicLifetime: normalizedRole === "provider" ? validatedCnicLifetime : false,
      experience: providerExperience || null,
      location: providerLocation || null,
      ratePerHour: providerRate,
      password: hashedPassword,
      profileColor: role === "provider" ? "#FF6B1A" : "#1A6EE0",
      isVerified: autoApproved,
      verificationStatus: autoApproved ? "approved" : "pending",
      // Providers remain offline until identity documents are uploaded and the
      // verification workflow has completed. Customer accounts do not use this
      // matching flag.
      isAvailable: normalizedRole !== "provider",
      rating: 0,
      ratingCount: 0,
      totalJobs: 0,
      isDeactivated: false,
      referralCode,
      referredBy: referredByUserId,
      referralCount: 0,
      termsAcceptedAt: new Date(),
      privacyAcceptedAt: new Date(),
      legalVersion: LEGAL_VERSION,
      emailVerified: false,
    };

    const adminNotice = await db.transaction(async tx => {
      await tx.insert(usersTable).values(newUser);
      await tx.insert(emailPreferencesTable).values({ userId: newUser.id }).onConflictDoNothing({ target: emailPreferencesTable.userId });
      return normalizedRole === "provider" && !autoApproved
        ? persistAdminNotification(tx, { title: "New provider verification", message: "A provider registered and requires verification.", type: "verification", link: `/admin/verification/${newUser.id}` }, `provider-registration:${newUser.id}`) : undefined;
    });
    publishAdminNotification(adminNotice);

    let emailVerification: Awaited<ReturnType<typeof sendEmailChallenge>> | null = null;
    if (normalizedEmail) {
      void queueWelcomeEmail(newUser).catch((error) => logger.warn({ err: error, userId: newUser.id }, "welcome email queue failed"));
      emailVerification = await sendEmailChallenge({
        userId: newUser.id,
        email: normalizedEmail,
        name: newUser.name,
        role: normalizedRole,
        purpose: "verify_email",
      }).catch((error) => {
        logger.warn({ err: error, userId: newUser.id }, "registration verification email failed");
        return null;
      });
    }

    const session = await issueSession(newUser, req);
    const token = session.token;

    return res.json({
      success: true,
      token,
      refreshToken: session.refreshToken,
      expiresInSeconds: session.expiresInSeconds,
      replacedSessionCount: session.replacedSessionCount,
      singleDeviceEnforced: session.singleDeviceEnforced,
      user: toSafeUser(newUser),
      emailVerificationRequired: Boolean(normalizedEmail),
      emailVerificationSent: Boolean(emailVerification?.success),
      emailVerificationExpiresInSeconds: emailVerification?.expiresInSeconds,
      emailVerificationResendAfterSeconds: emailVerification?.resendAfterSeconds,
      ...(emailVerification?.code ? { emailVerificationCode: emailVerification.code } : {}),
    });
  } catch (e) {
    logger.error({ err: e }, "register error");
    return res.status(500).json({ error: "Failed to register" });
  }
});

router.patch("/push-token", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const expoPushToken = typeof body.expoPushToken === "string" ? body.expoPushToken.trim() : "";
    const validExpoToken = /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/.test(expoPushToken);
    if (expoPushToken && !validExpoToken) {
      res.status(400).json({ error: "Invalid Expo push token", code: "INVALID_PUSH_TOKEN" });
      return;
    }
    const deviceId = normalizeSessionDeviceId(firstHeaderValue(req.headers["x-athoo-device-id"]) || (typeof body.deviceId === "string" ? body.deviceId : "")) || null;
    const platformRaw = typeof body.platform === "string" ? body.platform.trim().toLowerCase() : "";
    const platform = ["ios", "android", "web"].includes(platformRaw) ? platformRaw : null;

    // An Expo token represents one installed app instance. Transfer token
    // ownership atomically so a reused device cannot remain attached to a
    // previous account and receive that account's private notifications.
    const saved = await db.transaction(async (tx) => {
      if (!await lockActiveSession(tx, req.user!.sessionId!, req.user!.userId)) return false;

      if (expoPushToken) {
        await tx
          .update(usersTable)
          .set({ expoPushToken: null, updatedAt: new Date() })
          .where(and(eq(usersTable.expoPushToken, expoPushToken), ne(usersTable.id, req.user!.userId)));

        await tx
          .insert(pushTokensTable)
          .values({
            id: crypto.randomUUID(),
            userId: req.user!.userId,
            token: expoPushToken,
            deviceId,
            platform,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: pushTokensTable.token,
            set: { userId: req.user!.userId, deviceId, platform, updatedAt: new Date() },
          });
      } else if (deviceId) {
        await tx
          .delete(pushTokensTable)
          .where(and(eq(pushTokensTable.userId, req.user!.userId), eq(pushTokensTable.deviceId, deviceId)));
      } else {
        await tx
          .delete(pushTokensTable)
          .where(eq(pushTokensTable.userId, req.user!.userId));
      }

      const remaining = await tx
        .select({ token: pushTokensTable.token })
        .from(pushTokensTable)
        .where(eq(pushTokensTable.userId, req.user!.userId))
        .orderBy(desc(pushTokensTable.updatedAt))
        .limit(1);

      await tx
        .update(usersTable)
        .set({ expoPushToken: remaining[0]?.token ?? null, updatedAt: new Date() })
        .where(eq(usersTable.id, req.user!.userId));
      return true;
    });

    if (!saved) {
      res.status(401).json({ error: "Session expired or replaced by a newer login", code: "SESSION_REVOKED" });
      return;
    }
    res.json({ success: true, registered: Boolean(expoPushToken) });
  } catch (e) {
    logger.error({ err: e }, "save push token error");
    res.status(500).json({ error: "Failed to save push token" });
  }
});

router.get("/me", requireAuthAllowCommissionRecovery, async (req: AuthRequest, res: Response) => {
  try {
    const user = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, req.user!.userId),
    });

    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    res.json({ user: toSafeUser(user) });
  } catch (e) {
    logger.error({ err: e }, "get me error");
    res.status(500).json({ error: "Failed to load profile" });
  }
});

router.post("/biometric-preference", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const enabled = req.body?.enabled;
    if (typeof enabled !== "boolean") {
      res.status(400).json({ error: "enabled must be true or false", code: "INVALID_BIOMETRIC_PREFERENCE" });
      return;
    }

    const user = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, req.user!.userId),
    });
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    if (enabled && user.password) {
      const password = String(req.body?.password || "");
      if (!password) {
        res.status(400).json({ error: "Current password is required", code: "PASSWORD_REQUIRED" });
        return;
      }
      const valid = await bcrypt.compare(password, user.password);
      if (!valid) {
        res.status(401).json({ error: "Current password is incorrect", code: "PASSWORD_INCORRECT" });
        return;
      }
    }

    const [updated] = await db
      .update(usersTable)
      .set({ biometricEnabled: enabled, updatedAt: new Date() })
      .where(eq(usersTable.id, user.id))
      .returning();

    void recordUserEvent({
      actorId: user.id,
      actorName: user.name,
      actorRole: user.role,
      action: enabled ? "account.biometric_enabled" : "account.biometric_disabled",
      target: "user",
      targetId: user.id,
      ip: req.ip ?? null,
    });

    res.json({ success: true, user: toSafeUser(updated) });
  } catch (e) {
    logger.error({ err: e }, "biometric preference error");
    res.status(500).json({ error: "Failed to update biometric login" });
  }
});

router.patch("/me", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, req.user!.userId),
    });
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "Profile updates must be an object" });
      return;
    }
    if (body.name !== undefined) {
      const name = parsePlainText(body.name, { min: 2, max: 80 });
      if (name === null) {
        res.status(400).json({ error: "Name must be between 2 and 80 characters" });
        return;
      }
      updates.name = name;
    }
    if (body.bio !== undefined) {
      const bio = parsePlainText(body.bio ?? "", { min: 0, max: 500, multiline: true });
      if (bio === null) {
        res.status(400).json({ error: "Bio must be 500 characters or fewer" });
        return;
      }
      updates.bio = bio || null;
    }
    if (body.experience !== undefined) {
      if (user.role !== "provider") {
        res.status(403).json({ error: "Provider account required" });
        return;
      }
      const experience = parsePlainText(body.experience ?? "", { min: 0, max: 120 });
      if (experience === null) {
        res.status(400).json({ error: "Experience must be 120 characters or fewer" });
        return;
      }
      updates.experience = experience || null;
    }
    if (body.location !== undefined) {
      const location = parsePlainText(body.location ?? "", { min: 0, max: 160 });
      if (location === null) {
        res.status(400).json({ error: "Location must be 160 characters or fewer" });
        return;
      }
      updates.location = location || null;
    }
    if (body.profileImage !== undefined) {
      if (body.profileImage !== null && typeof body.profileImage !== "string") {
        return void res.status(400).json({ error: "Invalid profile photo reference" });
      }
      const profileImage = normalizeStoredObjectPath(body.profileImage);
      // Stronger successor to isOwnedUploadObjectPath(profileImage, ...): ownership alone is insufficient.
      if (profileImage && !(await isCleanOwnedUploadObjectPath(profileImage, user.id, ["shared", "private"], UPLOADED_IMAGE_TYPES))) {
        res.status(400).json({ error: "Profile photo must be uploaded through your Athoo account and pass security scanning before use" });
        return;
      }
      updates.profileImage = profileImage || null;
    }
    if (body.profileColor !== undefined) {
      const color = parsePlainText(body.profileColor ?? "", { max: 7 });
      if (color === null || (color !== "" && !/^#[0-9a-f]{6}$/i.test(color))) {
        res.status(400).json({ error: "Invalid profile color" });
        return;
      }
      updates.profileColor = color || null;
    }

    const forbidden = ["role", "email", "phone", "services", "ratePerHour", "isAvailable", "maxTravelDistanceKm", "verificationStatus", "isVerified", "adminRole", "adminPermissions", "pendingCommission", "totalCommission", "commissionLimit", "isBlocked", "isDeactivated", "accountStatus", "password", "adminNotes"];
    const attempted = forbidden.filter((field) => body[field] !== undefined);
    if (attempted.length) {
      res.status(403).json({ error: `Profile field changes require the approved workflow: ${attempted.join(", ")}` });
      return;
    }
    if (Object.keys(updates).length === 1) {
      res.status(400).json({ error: "No valid fields to update" });
      return;
    }

    const [updated] = await db.update(usersTable).set(updates).where(eq(usersTable.id, user.id)).returning();
    if (body.profileImage !== undefined) cleanupReplacedOwnedMedia(user.profileImage, updated.profileImage, user.id);

    const changedFields = Object.keys(updates).filter((field) => field !== "updatedAt");
    void recordUserEvent({
      actorId: user.id,
      actorName: user.name,
      actorRole: user.role,
      action: "account.profile_updated",
      target: "user",
      targetId: user.id,
      details: { fields: changedFields },
      ip: req.ip ?? null,
    });

    res.json({ user: toSafeUser(updated) });
  } catch (e) {
    logger.error({ err: e }, "update me error");
    res.status(500).json({ error: "Failed to update profile" });
  }
});

// Legacy account-destruction endpoints are intentionally blocked. Account
// deactivation and permanent deletion are high-risk actions and must pass the
// purpose-bound password/email-OTP/mobile-OTP step-up workflow in /api/me/account.
// Keeping an authenticated but unverified compatibility route would allow an
// older or malicious client to bypass that protection.
router.delete("/me", requireAuth, (_req: AuthRequest, res: Response) => {
  return res.status(410).json({
    error: "Fresh password or OTP verification is required. Update the app and try again.",
    code: "STEP_UP_REQUIRED",
  });
});

router.post("/deactivate", requireAuth, (_req: AuthRequest, res: Response) => {
  return res.status(410).json({
    error: "Fresh password or OTP verification is required. Update the app and try again.",
    code: "STEP_UP_REQUIRED",
  });
});

// GET /auth/users/:id — get public profile of any user
router.get("/users/:id", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, req.params.id as string),
    });

    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // Public profile responses must never inherit newly added private database columns.
    if (user.isBlocked || user.isDeactivated || user.accountStatus === "deleted" || user.role === "admin") {
      res.status(404).json({ error: "User not found" });
      return;
    }
    const profile = toPublicProvider(user);
    if (!profile) { res.status(404).json({ error: "User not found" }); return; }
    const { location: _privateLocation, ...publicProfile } = profile;
    res.json({ user: publicProfile });
  } catch (e) {
    logger.error({ err: e }, "get user error");
    res.status(500).json({ error: "Failed to get user" });
  }
});


function strongAdminPassword(value: string): boolean {
  return /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{12,}$/.test(value);
}

router.post("/admin-login", async (req, res) => {
  try {
    if (!validPasswordLogin(req.body)) return res.status(400).json({ error: "Valid admin credentials are required", code: "CREDENTIALS_REQUIRED" });
    const identifier = req.body.identifier.trim();
    const password = req.body.password;

    const normalizedPhone = cleanPhone(identifier);
    const normalizedEmail = identifier.toLowerCase();
    const user = await db.query.usersTable.findFirst({
      where: or(eq(usersTable.phone, normalizedPhone), eq(usersTable.phone, identifier), normalizedEmailCondition(normalizedEmail)),
    });
    const genericError = { error: "Invalid admin credentials" };
    if (!user || user.role !== "admin" || !user.password) {
      await db.insert(loginHistoryTable).values({ id: generateId(), userId: user?.id || null, phone: normalizedPhone || null, email: normalizedEmail.includes("@") ? normalizedEmail : null, role: "admin", method: "password", success: false, failReason: "Invalid admin credentials", ipAddress: req.ip, userAgent: req.headers["user-agent"] || null, deviceId: String(req.headers["x-athoo-device-id"] || "").trim().toLowerCase() || null }).catch(() => {});
      return res.status(401).json(genericError);
    }
    if (user.isDeactivated || user.isBlocked || user.accountStatus === "deleted") return res.status(403).json({ error: "Admin account is unavailable" });
    if (user.adminLockedUntil && new Date(user.adminLockedUntil).getTime() > Date.now()) {
      return res.status(423).json({ error: "Admin account is temporarily locked. Try again later." });
    }

    const valid = await bcrypt.compare(password, user.password);
    const policy = adminMfaPolicy(user.id);
    const suppliedCode = req.body?.mfaCode;
    let verifiedStep: number | null = null;
    if (valid && policy.required) {
      if (!policy.secret) return res.status(503).json({ error: "Admin verification is unavailable. Contact your administrator.", code: "ADMIN_MFA_UNAVAILABLE" });
      if (suppliedCode == null || suppliedCode === "") {
        return res.status(403).json({ error: "Enter the code from your authenticator app.", code: "ADMIN_MFA_REQUIRED" });
      }
      verifiedStep = matchAdminTotpStep(suppliedCode, policy.secret);
      if (verifiedStep !== null && verifiedStep <= (user.adminTotpLastStep ?? -1)) verifiedStep = null;
    }
    const invalidMfa = valid && policy.required && verifiedStep === null;
    const now = new Date();
    const canRecordAttempt = and(
      eq(usersTable.id, user.id),
      eq(usersTable.role, "admin"),
      eq(usersTable.password, user.password),
      sql`${usersTable.isBlocked} IS NOT TRUE`,
      sql`${usersTable.isDeactivated} IS NOT TRUE`,
      sql`${usersTable.accountStatus} IS DISTINCT FROM 'deleted'`,
      or(isNull(usersTable.adminLockedUntil), lte(usersTable.adminLockedUntil, now)),
    );

    if (!valid || invalidMfa) {
      const failures = sql`coalesce(${usersTable.adminFailedLoginCount}, 0) + 1`;
      const lockedUntil = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
      const [attempt] = await db.update(usersTable).set({
        adminFailedLoginCount: sql<number>`case when ${failures} >= 5 then 0 else ${failures} end`,
        adminLockedUntil: sql<Date | null>`case when ${failures} >= 5 then ${lockedUntil}::timestamp else null end`,
        updatedAt: now,
      }).where(canRecordAttempt).returning({ lockedUntil: usersTable.adminLockedUntil });
      const locked = Boolean(attempt?.lockedUntil);
      await db.insert(loginHistoryTable).values({ id: generateId(), userId: user.id, phone: user.phone, email: user.email, role: "admin", method: "password", success: false, failReason: locked ? "Admin account temporarily locked" : "Invalid admin credentials", ipAddress: req.ip, userAgent: req.headers["user-agent"] || null, deviceId: String(req.headers["x-athoo-device-id"] || "").trim().toLowerCase() || null }).catch(() => {});
      return res.status(locked ? 423 : 401).json(locked ? { error: "Admin account is temporarily locked for 15 minutes" } :
        invalidMfa ? { error: "Invalid or expired authenticator code. Wait for a new code and try again.", code: "ADMIN_MFA_INVALID" } : genericError);
    }

    const [accepted] = await db.update(usersTable)
      .set({
        adminFailedLoginCount: 0, adminLockedUntil: null, updatedAt: now,
        ...(verifiedStep !== null ? { adminTotpLastStep: verifiedStep } : {}),
      })
      .where(and(canRecordAttempt, verifiedStep === null ? undefined : sql`coalesce(${usersTable.adminTotpLastStep}, -1) < ${verifiedStep}`))
      .returning({ id: usersTable.id });
    if (!accepted) {
      return res.status(401).json(genericError);
    }
    const session = await createSession(user, {
      ipAddress: req.ip ?? null,
      userAgent: req.headers["user-agent"] ?? null,
      deviceId: firstHeaderValue(req.headers["x-athoo-device-id"]),
    }, 1, { passwordHash: user.password, adminMfaVerified: verifiedStep !== null });
    await db.insert(loginHistoryTable).values({ id: generateId(), userId: user.id, phone: user.phone, email: user.email, role: "admin", method: verifiedStep !== null ? "password_totp" : "password", success: true, ipAddress: req.ip, userAgent: req.headers["user-agent"] || null, deviceId: String(req.headers["x-athoo-device-id"] || "").trim().toLowerCase() || null }).catch(() => {});
    return res.json({ success: true, token: session.token, refreshToken: session.refreshToken, expiresInSeconds: session.expiresInSeconds, refreshExpiresAt: session.refreshExpiresAt, replacedSessionCount: session.replacedSessionCount, singleDeviceEnforced: session.singleDeviceEnforced, user: toSafeUser(user) });
  } catch (e) {
    if (e instanceof SessionCredentialsChangedError) return res.status(401).json({ error: "Sign-in details changed. Please try again." });
    logger.error({ err: e }, "admin-login error");
    return res.status(500).json({ error: "Admin login failed" });
  }
});

// POST /auth/login — sign in with email/phone + password
router.post("/login", async (req, res) => {
  try {
    if (!validPasswordLogin(req.body)) {
      res.status(400).json({ error: "Email/phone and password are required.", code: "CREDENTIALS_REQUIRED" });
      return;
    }

    const { identifier, password, role } = req.body;
    const normalizedIdentifier = identifier.trim();
    const normalizedPhone = cleanPhone(normalizedIdentifier);
    const normalizedEmail = normalizedIdentifier.toLowerCase();
    const expectedRole = cleanRole(role);
    if (!expectedRole) {
      return res.status(400).json({ error: "Select Customer or Provider before signing in.", code: "ROLE_REQUIRED" });
    }

    const identityMatches = await db.query.usersTable.findMany({
      where: or(
        eq(usersTable.phone, normalizedPhone),
        eq(usersTable.phone, normalizedIdentifier),
        normalizedEmailCondition(normalizedEmail),
      ),
    });
    const user = identityMatches.find((candidate) => candidate.role === expectedRole) || null;
    const otherAccount = identityMatches.find((candidate) => candidate.role === "customer" || candidate.role === "provider");
    const candidate = user || otherAccount;
    // Run one password check for unknown, OTP-only and known accounts alike.
    // Account/role/status hints are revealed only after proof of the password.
    const valid = await bcrypt.compare(password, candidate?.password || DUMMY_PASSWORD_LOGIN_HASH);
    if (!candidate?.password || !valid) {
      if (user) {
        db.insert(loginHistoryTable).values({ id: generateId(), userId: user.id, phone: user.phone, email: user.email, role: user.role, method: "password", success: false, failReason: "Invalid credentials", ipAddress: req.ip, userAgent: req.headers["user-agent"] || null, deviceId: String(req.headers["x-athoo-device-id"] || "").trim().toLowerCase() || null }).catch(() => {});
      }
      return res.status(401).json(GENERIC_PASSWORD_LOGIN_ERROR);
    }
    if (!user) {
      const actualRole = candidate.role === "provider" ? "provider" : "customer";
      return res.status(409).json({
        error: `This account is registered as a ${actualRole}. Choose ${actualRole === "provider" ? "Provider" : "Customer"} sign in.`,
        code: "ACCOUNT_ROLE_MISMATCH",
        actualRole,
      });
    }
    const unavailable = accountUnavailableResponse(user, expectedRole);
    if (unavailable) return res.status(unavailable.status).json({ error: unavailable.error, code: unavailable.code });

    if (await isAuthIdentityBlacklisted(user.phone, user.email)) {
      return res.status(403).json({ error: "This account is suspended. Please contact Athoo Support.", code: "ACCOUNT_SUSPENDED" });
    }

    const userAgent = String(req.headers["user-agent"] || "");
    const deviceId = String(req.headers["x-athoo-device-id"] || "").trim().toLowerCase();
    const [seenDevice] = await Promise.all([
      hasSeenDevice(user.id, deviceId, userAgent),
      recordUserActivity(user, true),
    ]);
    const session = await issueSession(user, req, candidate.password);
    const token = session.token;

    db.insert(loginHistoryTable).values({ id: generateId(), userId: user.id, phone: user.phone, email: user.email, role: user.role, method: "password", success: true, ipAddress: req.ip, userAgent: userAgent || null, deviceId: deviceId || null }).catch(() => {});
    if (!seenDevice) void queueNewDeviceEmail(user, { device: userAgent, deviceId, ip: req.ip }).catch(() => undefined);

    return res.json({
      success: true,
      token,
      refreshToken: session.refreshToken,
      expiresInSeconds: session.expiresInSeconds,
      replacedSessionCount: session.replacedSessionCount,
      singleDeviceEnforced: session.singleDeviceEnforced,
      user: toSafeUser(user),
    });
  } catch (e) {
    if (e instanceof SessionCredentialsChangedError) return res.status(401).json({ error: "Sign-in details changed. Please try again." });
    logger.error({ err: e }, "login error");
    return res.status(500).json({ error: "We could not sign you in. Please try again.", code: "LOGIN_FAILED" });
  }
});

// POST /auth/set-password — set or change password (authenticated)
router.post("/set-password", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { currentPassword, newPassword } = req.body as {
      currentPassword?: string;
      newPassword: string;
    };

    if (!newPassword || newPassword.length < 8) {
      res.status(400).json({ error: "Password must be at least 8 characters" });
      return;
    }

    const user = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, req.user!.userId),
    });

    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    if (user.password) {
      if (!currentPassword) {
        res
          .status(400)
          .json({ error: "Current password is required to set a new password" });
        return;
      }

      const valid = await bcrypt.compare(currentPassword, user.password);

      if (!valid) {
        res.status(401).json({ error: "Current password is incorrect" });
        return;
      }
    }

    const hashed = await bcrypt.hash(newPassword, 10);

    await db
      .update(usersTable)
      .set({ password: hashed, biometricEnabled: false, updatedAt: new Date() })
      .where(eq(usersTable.id, req.user!.userId));
    await revokeAllUserSessions(req.user!.userId, "password_changed");
    void queuePasswordChangedEmail(user, "changed").catch((error) =>
      logger.warn({ err: error, userId: user.id }, "password changed email queue failed"),
    );

    res.json({ success: true, message: "Password set successfully. Please sign in again." });
  } catch (e) {
    logger.error({ err: e }, "set-password error");
    res.status(500).json({ error: "Failed to set password" });
  }
});
// ==
// FORGOT PASSWORD FLOW
// ==

// 1. Send reset OTP (accepts phone OR email as identifier)
router.post("/forgot-password/send-otp", async (req, res) => {
  try {
    const { phone, email, identifier, role: rawRole } = req.body;
    const suppliedIdentity = identifier || phone || email;
    const rawInput = typeof suppliedIdentity === "string" ? suppliedIdentity.trim() : "";

    if (!rawInput || rawInput.length < 3 || rawInput.length > 320) {
      return res.status(400).json({ error: "A valid phone number or email address is required" });
    }

    const expectedRole = rawRole === undefined ? null : cleanRole(String(rawRole));
    if (rawRole !== undefined && !expectedRole) {
      return res.status(400).json({
        error: "Select Customer or Provider before requesting a password reset.",
        code: "ROLE_REQUIRED",
      });
    }

    const isEmail = rawInput.includes("@");
    let user;
    let normalizedPhone: string;

    if (isEmail) {
      const cleanedEmail = normalizeEmailAddress(rawInput);
      if (!cleanedEmail) {
        return res.status(400).json({ error: "Please enter a valid phone number or email address" });
      }
      const matchingUser = await db.query.usersTable.findFirst({
        where: and(
          normalizedEmailCondition(cleanedEmail),
          eq(usersTable.emailVerified, true),
          expectedRole ? eq(usersTable.role, expectedRole) : undefined,
        ),
      });
      // Keep the response generic, but never deliver recovery codes to an
      // unverified email address.
      user = matchingUser;
      if (!user) {
        const digest = crypto.createHash("sha256").update(cleanedEmail).digest("hex");
        normalizedPhone = `000${(BigInt(`0x${digest.slice(0, 12)}`) % 10_000_000n).toString().padStart(7, "0")}`;
      } else {
        normalizedPhone = user.phone;
      }
    } else {
      normalizedPhone = cleanPhone(rawInput);
      if (normalizedPhone.length < 10) {
        return res.status(400).json({ error: "Please enter a valid phone number or email address" });
      }
      user = await db.query.usersTable.findFirst({
        where: and(
          eq(usersTable.phone, normalizedPhone),
          expectedRole ? eq(usersTable.role, expectedRole) : undefined,
        ),
      });
    }

    if (user?.role === "admin") user = undefined;
    if (user && await isAuthIdentityBlacklisted(user.phone, user.email)) user = undefined;

    const code = generateOtp();
    const isDev = process.env.NODE_ENV === "development" && process.env.ALLOW_DEV_OTP_RESPONSE === "true";
    let emailSent = false;
    let whatsappSent = false;
    let smsSent = false;
    let deliveryChannel: string | null = null;
    let otpId: string | null = null;
    let challengeOtpId: string | null = null;
    if (user) {
      const reservation = await reserveAuthenticationOtp({
        id: generateId(),
        phone: normalizedPhone,
        purpose: "password_reset",
        role: user.role === "provider" ? "provider" : "customer",
        codeHash: hashOtp(normalizedPhone, code, "password_reset"),
        ttlSeconds: OTP_TTL_SECONDS,
        cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
      if (reservation.ok) otpId = reservation.id;
      challengeOtpId = reservation.ok ? reservation.id : reservation.existingId;
    }

    if (user && otpId) {

      const otpDelivery = await deliverAuthenticationOtp({
        otpId,
        phone: normalizedPhone,
        code,
        purpose: "password_reset",
        role: user.role === "provider" ? "provider" : "customer",
        expiresMinutes: Math.ceil(OTP_TTL_SECONDS / 60),
        email: user.emailVerified ? user.email : null,
        userId: user.id,
        userName: user.name,
      });
      whatsappSent = otpDelivery.whatsappSent;
      emailSent = otpDelivery.emailSent;
      smsSent = otpDelivery.smsSent;
      deliveryChannel = otpDelivery.deliveryChannel;

      if (!isDev && !otpDelivery.delivered && otpId) {
        await db.update(otpsTable).set({ used: true, invalidatedReason: "delivery_failed" }).where(eq(otpsTable.id, otpId));
        logger.warn(
          { otpId, userId: user.id },
          "password reset OTP could not be delivered through a production channel",
        );
      }
      else if (otpId) {
        await db.update(otpsTable).set({
          deliveryChannel: isDev && !otpDelivery.delivered ? "development" : deliveryChannel,
          deliveredAt: new Date(),
        }).where(eq(otpsTable.id, otpId));
      }
    }

    const maskedPhone = normalizedPhone.length >= 4
      ? "*".repeat(Math.max(0, normalizedPhone.length - 4)) + normalizedPhone.slice(-4)
      : "****";
    const challengeToken = signPurposeToken(
      { userId: sealResetChallenge(challengeOtpId), role: "reset", purpose: "password_reset_challenge" },
      "10m",
    );

    return res.json({
      success: true,
      challengeToken,
      expiresInSeconds: OTP_TTL_SECONDS,
      resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      // Delivery details are intentionally hidden outside development so this
      // endpoint cannot be used to discover whether an account exists.
      ...(isDev && user && otpId ? { code, maskedPhone, emailSent, whatsappSent, smsSent, deliveryChannel } : {}),
      message: "If an account matches those details, a reset OTP has been sent.",
    });
  } catch (e) {
    logger.error({ err: e }, "forgot send otp error");
    res.status(500).json({ error: "Failed to send OTP" });
    return;
  }
});

// 2. Verify reset OTP — marks OTP used and issues a short-lived signed reset token
router.post("/forgot-password/verify-otp", async (req, res) => {
  try {
    const { challengeToken, phone, code } = req.body as { challengeToken?: string; phone?: string; code?: string };

    if (typeof code !== "string" || !/^\d{4}$/.test(code.trim()) || (!challengeToken && !phone)) {
      return res.status(400).json({ error: "Verification challenge and OTP are required" });
    }

    let normalizedPhone = "";
    let challengeOtpId: string | null = null;
    let sealed = false;
    if (challengeToken) {
      if (typeof challengeToken !== "string" || challengeToken.length > 4096) {
        return res.status(400).json(GENERIC_RESET_CODE_ERROR);
      }
      const challenge = verifyToken(challengeToken);
      if (
        !challenge ||
        challenge.tokenType !== "purpose" ||
        challenge.role !== "reset" ||
        challenge.purpose !== "password_reset_challenge" ||
        typeof challenge.userId !== "string"
      ) {
        return res.status(400).json({ error: "Reset request is invalid or expired. Please start again." });
      }
      sealed = isSealedResetChallenge(challenge.userId);
      if (sealed) {
        challengeOtpId = openResetChallenge(challenge.userId);
        if (!challengeOtpId) return res.status(400).json(GENERIC_RESET_CODE_ERROR);
      } else {
        // Accept only short-lived pre-rollout tokens during a rolling deployment.
        if (!challenge.userId.startsWith("reset-challenge:")) return res.status(400).json(GENERIC_RESET_CODE_ERROR);
        normalizedPhone = cleanPhone(challenge.userId.slice("reset-challenge:".length));
        if (!normalizedPhone) return res.status(400).json(GENERIC_RESET_CODE_ERROR);
      }
    } else {
      // Backward compatibility for an older mobile build during rollout.
      normalizedPhone = typeof phone === "string" && phone.length <= 32 ? cleanPhone(phone) : "";
      if (!normalizedPhone) return res.status(400).json(GENERIC_RESET_CODE_ERROR);
    }

    // v2 binds to one OTP record, including during resends/cooldown. Decoys
    // have indistinguishable signed claims but never reference a stored OTP.
    const otp = sealed
      ? await db.query.otpsTable.findFirst({ where: and(eq(otpsTable.id, challengeOtpId!), eq(otpsTable.purpose, "password_reset")) })
      : await latestOtp(normalizedPhone, "password_reset");
    if (sealed && otp) normalizedPhone = otp.phone;
    const reject = () => res.status(400).json(GENERIC_RESET_CODE_ERROR);
    if (!otp || otp.used) {
      return reject();
    }
    if (new Date(otp.expiresAt).getTime() <= Date.now()) {
      await db.update(otpsTable).set({ used: true, invalidatedReason: "expired" }).where(and(eq(otpsTable.id, otp.id), eq(otpsTable.used, false)));
      return reject();
    }
    const validCode = otpHashMatches(otp.code, hashOtp(normalizedPhone, code.trim(), "password_reset"));
    if (!validCode) {
      const nextAttempts = sql<number>`coalesce(${otpsTable.attempts}, 0) + 1`;
      const limit = sql<number>`coalesce(nullif(${otpsTable.maxAttempts}, 0), ${OTP_MAX_ATTEMPTS})`;
      const [updated] = await db.update(otpsTable).set({
        attempts: nextAttempts,
        used: sql<boolean>`${nextAttempts} >= ${limit}`,
        invalidatedReason: sql<string | null>`case when ${nextAttempts} >= ${limit} then 'attempt_limit' else ${otpsTable.invalidatedReason} end`,
      }).where(and(eq(otpsTable.id, otp.id), eq(otpsTable.used, false), otpIsUnexpired, sql`coalesce(${otpsTable.attempts}, 0) < ${limit}`)).returning({ attempts: otpsTable.attempts, used: otpsTable.used });
      return reject();
    }

    // Do not allow a previously issued code to authenticate a user whose
    // role or blacklist status has changed since challenge issuance.
    const currentUser = await db.query.usersTable.findFirst({ where: eq(usersTable.phone, normalizedPhone) });
    if (!currentUser || currentUser.role === "admin" || (otp.role && otp.role !== currentUser.role) ||
      await isAuthIdentityBlacklisted(currentUser.phone, currentUser.email)) {
      return reject();
    }

    const [consumed] = await db.update(otpsTable).set({ used: true, invalidatedReason: "verified" }).where(and(
      eq(otpsTable.id, otp.id), eq(otpsTable.used, false),
      otpIsUnexpired,
      sql`coalesce(${otpsTable.attempts}, 0) < coalesce(nullif(${otpsTable.maxAttempts}, 0), ${OTP_MAX_ATTEMPTS})`,
    )).returning({ id: otpsTable.id });
    if (!consumed) return reject();

    // Issue a short-lived reset token — step 3 MUST present this to prove OTP was verified.
    // Without it, any caller who knows a phone number could skip to step 3.
    const resetToken = signPurposeToken({ userId: `reset:${normalizedPhone}`, role: "reset", purpose: "password_reset", otpId: otp.id }, "10m");

    res.json({ success: true, resetToken });
    return;
  } catch (e) {
    logger.error({ err: e }, "forgot verify otp error");
    res.status(500).json({ error: "Failed to verify OTP" });
    return;
  }
});

// 3. Reset password — requires the signed resetToken issued by step 2
router.post("/forgot-password/reset", async (req, res) => {
  try {
    const { resetToken, newPassword } = req.body;

    if (typeof resetToken !== "string" || !resetToken || resetToken.length > 4096 || typeof newPassword !== "string" || newPassword.length < 8 || Buffer.byteLength(newPassword, "utf8") > 72) {
      return res.status(400).json({ error: "Valid reset token and password (min 8 chars) required" });
    }

    // Verify the reset token and extract phone — reject any caller without it
    const tokenPayload = verifyToken(resetToken);
    if (!tokenPayload || tokenPayload.tokenType !== "purpose" || tokenPayload.role !== "reset" || tokenPayload.purpose !== "password_reset" || !tokenPayload.otpId || !tokenPayload.userId.startsWith("reset:")) {
      return res.status(400).json({ error: "Reset token is invalid or expired. Please start over." });
    }
    const normalizedPhone = String(tokenPayload.userId || "").replace("reset:", "");
    if (!normalizedPhone) {
      return res.status(400).json({ error: "Invalid reset token payload" });
    }

    const user = await db.query.usersTable.findFirst({
      where: eq(usersTable.phone, normalizedPhone),
    });

    if (!user || user.role === "admin" || await isAuthIdentityBlacklisted(user.phone, user.email)) {
      return res.status(400).json({ error: "Reset token is invalid or expired. Please start over." });
    }

    const hashed = await bcrypt.hash(newPassword, 10);

    const reset = await commitPasswordReset({
      otpId: tokenPayload.otpId,
      userId: user.id,
      phone: normalizedPhone,
      role: user.role,
      passwordHash: hashed,
    });
    if (!reset) {
      return res.status(400).json({ error: "Reset token is invalid or expired. Please start over." });
    }
    disconnectUserSessions(user.id, undefined, "password_reset");
    void queuePasswordChangedEmail(user, "reset").catch((error) =>
      logger.warn({ err: error, userId: user.id }, "password reset confirmation email queue failed"),
    );

    void recordUserEvent({
      actorId: user.id,
      actorName: user.name,
      actorRole: user.role,
      action: "account.password_reset",
      target: "user",
      targetId: user.id,
      details: { method: "forgot_password_otp", sessionsRevoked: true },
      ip: req.ip ?? null,
    });

    res.json({ success: true, message: "Password reset successful" });
    return;
  } catch (e) {
    logger.error({ err: e }, "reset password error");
    res.status(500).json({ error: "Failed to reset password" });
    return;
  }
});
// Refresh an access token. Refresh tokens rotate on every successful use.
router.post("/refresh", async (req, res) => {
  const refreshToken = String(req.body?.refreshToken || "");
  if (!refreshToken) return res.status(400).json({ error: "Refresh token required" });
  const result = await rotateSession(refreshToken, {
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] || null,
    deviceId: firstHeaderValue(req.headers["x-athoo-device-id"]),
  });
  if (!result) return res.status(401).json({ error: "Refresh session is invalid or expired" });
  return res.json({ success: true, token: result.token, refreshToken: result.refreshToken, expiresInSeconds: result.expiresInSeconds, user: toSafeUser(result.user) });
});

router.post("/logout", requireAuthAllowCommissionRecovery, async (req: AuthRequest, res: Response) => {
  const deviceId = normalizeSessionDeviceId(firstHeaderValue(req.headers["x-athoo-device-id"]));
  await logoutSession(req.user!.sessionId!, req.user!.userId, deviceId, false);
  return res.json({ success: true });
});

router.post("/logout-all", requireAuth, async (req: AuthRequest, res: Response) => {
  await logoutSession(req.user!.sessionId!, req.user!.userId, null, true);
  return res.json({ success: true });
});

// ==
// SWITCH ROLE (Customer <-> Provider)
// ==
router.post("/switch-role", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;

    const user = await db.query.usersTable.findFirst({
      where: eq(usersTable.id, userId),
    });

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const requestedRole = cleanRole((req.body as { role?: string } | undefined)?.role);
    const newRole = requestedRole || (user.role === "customer" ? "provider" : "customer");

    if (newRole === user.role) {
      const token = signAccessToken(user, req.user!.sessionId!);
      return res.json({ success: true, token, user: toSafeUser(user) });
    }

    if (newRole === "provider") {
      const hasProviderProfile =
        (Array.isArray(user.services) && user.services.length > 0) ||
        Boolean(user.bio && user.bio.trim()) ||
        Boolean(user.experience && user.experience.trim()) ||
        typeof user.ratePerHour === "number";

      if (!hasProviderProfile) {
        return res.status(400).json({
          error: "PROVIDER_PROFILE_REQUIRED",
          message: "You do not have a provider account yet. Please complete provider registration first.",
        });
      }
    }

    const updateFields: Record<string, unknown> = {
      role: newRole,
      updatedAt: new Date(),
    };

    // Security: if switching customer → provider, reset verificationStatus to "pending".
    // This prevents a previously-approved provider from toggling roles to skip re-verification.
    if (newRole === "provider" && user.role !== "provider") {
      updateFields.verificationStatus = "pending";
    }

    const [updatedUser] = await db
      .update(usersTable)
      .set(updateFields as any)
      .where(and(
        eq(usersTable.id, userId),
        eq(usersTable.role, user.role),
        eq(usersTable.isBlocked, false),
        newRole === "customer" ? sql`coalesce(${usersTable.pendingCommission}, 0) <= 0` : undefined,
      ))
      .returning();
    if (!updatedUser) {
      return res.status(409).json({
        error: "Unable to switch roles. If you have outstanding commission, settle it first.",
        code: "ROLE_SWITCH_UNAVAILABLE",
      });
    }

    const token = signAccessToken(updatedUser, req.user!.sessionId!);

    void recordUserEvent({
      actorId: userId,
      actorName: user.name,
      actorRole: newRole,
      action: "account.role_switched",
      target: "user",
      targetId: userId,
      details: { fromRole: user.role, toRole: newRole, verificationStatus: updateFields.verificationStatus ?? user.verificationStatus },
      ip: req.ip ?? null,
    });

    return res.json({
      success: true,
      token,
      user: toSafeUser(updatedUser),
    });
  } catch (e) {
    logger.error({ err: e }, "switch role error");
    return res.status(500).json({ error: "Failed to switch role" });
  }
});

export default router;
