import crypto from "node:crypto";
import { db, pool } from "@workspace/db";
import { emailVerificationChallengesTable, usersTable } from "@workspace/db/schema";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { accountUnavailableResponse } from "./authOtpPolicy";
import { deliverEmailNow, queueEmail } from "./emailDelivery";
import { logger } from "./logger";

export type EmailChallengePurpose =
  | "verify_email"
  | "login"
  | "email_change"
  | "account_deactivate"
  | "account_delete"
  | "account_phone_change";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmailAddress(value: unknown): string {
  if (typeof value !== "string" || value.length > 320) return "";
  const email = value.trim().toLowerCase();
  return EMAIL_PATTERN.test(email) && email.length <= 254 ? email : "";
}

function secret(): string {
  const value = String(process.env.EMAIL_OTP_HASH_SECRET || process.env.OTP_HASH_SECRET || process.env.JWT_SECRET || "").trim();
  if (!value) throw new Error("EMAIL_OTP_HASH_SECRET, OTP_HASH_SECRET, or JWT_SECRET is required");
  return value;
}

function hashCode(userId: string, email: string, purpose: EmailChallengePurpose, code: string): string {
  return crypto.createHmac("sha256", secret()).update(`${userId}|${email}|${purpose}|${code}`).digest("hex");
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function generateCode(): string {
  return crypto.randomInt(100000, 1_000_000).toString();
}

export function getEmailOtpPolicy() {
  const bounded = (value: string | undefined, fallback: number, min: number, max: number) => {
    const number = Number(value || fallback);
    return Number.isSafeInteger(number) ? Math.max(min, Math.min(max, number)) : fallback;
  };
  const ttlSeconds = bounded(process.env.EMAIL_OTP_TTL_SECONDS, 600, 120, 1800);
  const resendAfterSeconds = bounded(process.env.EMAIL_OTP_RESEND_COOLDOWN_SECONDS, 45, 20, 300);
  const maxAttempts = bounded(process.env.EMAIL_OTP_MAX_ATTEMPTS, 5, 3, 10);
  return { ttlSeconds, resendAfterSeconds, maxAttempts };
}

// An email proof is bound to both the account and the exact current address.
// Lock the account row so a concurrent address/role change cannot cause a code
// issued to an earlier mailbox to verify a new mailbox.
export async function markCurrentEmailVerified(userId: string, email: string, role: string) {
  const normalized = normalizeEmailAddress(email);
  if (!normalized) return null;
  return db.transaction(async tx => {
    const [current] = await tx.select().from(usersTable).where(eq(usersTable.id, userId)).for("update");
    if (!current || current.role !== role || normalizeEmailAddress(current.email) !== normalized || accountUnavailableResponse(current)) return null;
    if (current.emailVerified) {
      const { id, name, email, emailVerified, phone, role, updatedAt } = current;
      return { id, name, email, emailVerified, phone, role, updatedAt };
    }
    const [updated] = await tx.update(usersTable).set({ emailVerified: true, updatedAt: new Date() })
      .where(eq(usersTable.id, userId)).returning({
        id: usersTable.id, name: usersTable.name, email: usersTable.email,
        emailVerified: usersTable.emailVerified, phone: usersTable.phone,
        role: usersTable.role, updatedAt: usersTable.updatedAt,
      });
    return updated || null;
  });
}

export async function sendEmailChallenge(args: {
  userId: string;
  email: string;
  name: string;
  role?: string | null;
  purpose: EmailChallengePurpose;
}): Promise<{
  success: boolean;
  expiresInSeconds: number;
  resendAfterSeconds: number;
  deliveryId?: string;
  code?: string;
  errorCode?: string;
}> {
  if (
    args.purpose === "verify_email" &&
    String(process.env.EMAIL_REGISTRATION_VERIFICATION_ENABLED || "false").toLowerCase() !== "true"
  ) {
    return {
      success: false,
      expiresInSeconds: 0,
      resendAfterSeconds: 0,
      errorCode: "EMAIL_REGISTRATION_VERIFICATION_DISABLED",
    };
  }

  const email = normalizeEmailAddress(args.email);
  if (!email) return { success: false, expiresInSeconds: 0, resendAfterSeconds: 0, errorCode: "INVALID_EMAIL" };
  const policy = getEmailOtpPolicy();
  const code = generateCode();
  const id = crypto.randomUUID();
  const scope = and(eq(emailVerificationChallengesTable.userId, args.userId), eq(emailVerificationChallengesTable.purpose, args.purpose));
  try {
    const reservation = await db.transaction(async tx => {
      // Serialize cooldown, replacement and insertion across all API instances.
      // Never hold the database lock while calling an external provider.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["email-challenge", args.userId, args.purpose])}, 0))`);
      const latest = await tx.query.emailVerificationChallengesTable.findFirst({
        where: scope,
        orderBy: [desc(emailVerificationChallengesTable.createdAt), desc(emailVerificationChallengesTable.id)],
      });
      const now = new Date();
      const remainingMs = (latest?.createdAt?.getTime() || 0) + policy.resendAfterSeconds * 1000 - now.getTime();
      if (latest && remainingMs > 0) {
        return { success: false, expiresInSeconds: Math.max(0, Math.ceil((latest.expiresAt.getTime() - now.getTime()) / 1000)),
          resendAfterSeconds: Math.ceil(remainingMs / 1000), errorCode: "EMAIL_OTP_RESEND_COOLDOWN" };
      }
      await tx.update(emailVerificationChallengesTable).set({ usedAt: now, invalidatedReason: "replaced_by_new_code" })
        .where(and(scope, isNull(emailVerificationChallengesTable.usedAt)));
      await tx.insert(emailVerificationChallengesTable).values({
        id, userId: args.userId, email, purpose: args.purpose, role: args.role || null,
        codeHash: hashCode(args.userId, email, args.purpose, code), attempts: 0, maxAttempts: policy.maxAttempts,
        expiresAt: new Date(now.getTime() + policy.ttlSeconds * 1000), createdAt: now,
      });
      return null;
    });
    if (reservation) return reservation;
  } catch (error: any) {
    if (String(error?.cause?.code || error?.code || "") === "23505") {
      return { success: false, expiresInSeconds: policy.ttlSeconds, resendAfterSeconds: policy.resendAfterSeconds, errorCode: "EMAIL_OTP_RESEND_COOLDOWN" };
    }
    throw error;
  }

  const accountAction = args.purpose === "account_deactivate"
    ? "temporarily deactivate your account"
    : args.purpose === "account_delete"
      ? "schedule permanent account deletion"
      : args.purpose === "account_phone_change" ? "change your registered phone number" : null;
  const templateKey = accountAction
    ? "account_action_otp"
    : args.purpose === "login"
      ? "email_login_otp"
      : "email_verification";
  const delivery = await deliverEmailNow({
    userId: args.userId,
    to: email,
    templateKey,
    category: "security",
    dedupeKey: `email-challenge:${id}`,
    variables: {
      name: args.name,
      code,
      expiresMinutes: Math.ceil(policy.ttlSeconds / 60),
      action: accountAction,
      category: "security",
    },
    metadata: {
      challengeId: id,
      purpose: args.purpose,
      ...(args.purpose === "email_change" ? { allowPendingAddress: true } : {}),
    },
  }).catch(() => null);
  if (!delivery?.ok) {
    logger.warn({ purpose: args.purpose, errorCode: delivery?.errorCode || "EMAIL_DELIVERY_FAILED" }, "Email verification delivery failed");
    await db.update(emailVerificationChallengesTable).set({ usedAt: new Date(), invalidatedReason: "delivery_failed" })
      .where(and(eq(emailVerificationChallengesTable.id, id), isNull(emailVerificationChallengesTable.usedAt)));
    return {
      success: false,
      expiresInSeconds: policy.ttlSeconds,
      resendAfterSeconds: policy.resendAfterSeconds,
      deliveryId: delivery?.deliveryId,
      errorCode: delivery?.errorCode || "EMAIL_DELIVERY_FAILED",
    };
  }

  const exposeCode = process.env.NODE_ENV === "development" && process.env.ALLOW_DEV_OTP_RESPONSE === "true";
  return {
    success: true,
    expiresInSeconds: policy.ttlSeconds,
    resendAfterSeconds: policy.resendAfterSeconds,
    deliveryId: delivery.deliveryId,
    ...(exposeCode ? { code } : {}),
  };
}

export async function verifyEmailChallenge(args: {
  userId: string;
  email: string;
  purpose: EmailChallengePurpose;
  code: string;
  role?: string | null;
}): Promise<{ success: boolean; code?: string; attemptsRemaining?: number }> {
  const email = normalizeEmailAddress(args.email);
  const inputCode = String(args.code || "").trim();
  if (!email || !/^\d{6}$/.test(inputCode)) return { success: false, code: "EMAIL_OTP_INVALID" };
  const challenge = await db.query.emailVerificationChallengesTable.findFirst({
    where: and(
      eq(emailVerificationChallengesTable.userId, args.userId),
      eq(emailVerificationChallengesTable.email, email),
      eq(emailVerificationChallengesTable.purpose, args.purpose),
      isNull(emailVerificationChallengesTable.usedAt),
    ),
    orderBy: desc(emailVerificationChallengesTable.createdAt),
  });
  if (!challenge) return { success: false, code: "EMAIL_OTP_INVALID" };
  if (args.role && challenge.role && challenge.role !== args.role) return { success: false, code: "ROLE_MISMATCH" };
  if (new Date(challenge.expiresAt).getTime() <= Date.now()) {
    await db.update(emailVerificationChallengesTable).set({ usedAt: new Date(), invalidatedReason: "expired" })
      .where(and(eq(emailVerificationChallengesTable.id, challenge.id), isNull(emailVerificationChallengesTable.usedAt)));
    return { success: false, code: "EMAIL_OTP_EXPIRED" };
  }
  if ((challenge.attempts || 0) >= (challenge.maxAttempts || 5)) {
    await db.update(emailVerificationChallengesTable).set({ usedAt: new Date(), invalidatedReason: "attempt_limit" })
      .where(and(eq(emailVerificationChallengesTable.id, challenge.id), isNull(emailVerificationChallengesTable.usedAt)));
    return { success: false, code: "EMAIL_OTP_ATTEMPT_LIMIT", attemptsRemaining: 0 };
  }
  const valid = safeEqual(challenge.codeHash, hashCode(args.userId, email, args.purpose, inputCode));
  if (!valid) {
    const attemptResult = await pool.query<{ attempts: number; max_attempts: number; used_at: Date | null }>(
      `UPDATE email_verification_challenges
       SET attempts = attempts + 1,
           used_at = CASE WHEN attempts + 1 >= max_attempts THEN (now() AT TIME ZONE 'UTC') ELSE used_at END,
           invalidated_reason = CASE WHEN attempts + 1 >= max_attempts THEN 'attempt_limit' ELSE invalidated_reason END
       WHERE id = $1 AND used_at IS NULL AND expires_at > (now() AT TIME ZONE 'UTC') AND attempts < max_attempts
       RETURNING attempts, max_attempts, used_at`,
      [challenge.id],
    );
    const updated = attemptResult.rows[0];
    if (!updated) return { success: false, code: "EMAIL_OTP_INVALID", attemptsRemaining: 0 };
    const exhausted = Boolean(updated.used_at) || updated.attempts >= updated.max_attempts;
    return {
      success: false,
      code: exhausted ? "EMAIL_OTP_ATTEMPT_LIMIT" : "EMAIL_OTP_INCORRECT",
      attemptsRemaining: Math.max(0, updated.max_attempts - updated.attempts),
    };
  }
  const consumed = await pool.query<{ id: string }>(
    `UPDATE email_verification_challenges
     SET used_at = (now() AT TIME ZONE 'UTC'), invalidated_reason = 'verified'
     WHERE id = $1 AND used_at IS NULL AND expires_at > (now() AT TIME ZONE 'UTC') AND attempts < max_attempts
     RETURNING id`,
    [challenge.id],
  );
  return consumed.rows[0] ? { success: true } : { success: false, code: "EMAIL_OTP_INVALID" };
}

export async function queueWelcomeEmail(user: { id: string; email?: string | null; name: string; role: string }) {
  const email = normalizeEmailAddress(user.email);
  if (!email) return null;
  return queueEmail({
    userId: user.id,
    to: email,
    templateKey: "welcome",
    category: "security",
    dedupeKey: `welcome:${user.id}`,
    variables: { name: user.name, role: user.role, category: "security" },
  });
}

export async function queuePasswordChangedEmail(user: { id: string; email?: string | null; name: string }, reason: "changed" | "reset") {
  const email = normalizeEmailAddress(user.email);
  if (!email) return null;
  return queueEmail({
    userId: user.id,
    to: email,
    templateKey: "password_changed",
    category: "security",
    dedupeKey: `password-${reason}:${user.id}:${Date.now()}`,
    variables: { name: user.name, timestamp: new Date().toISOString(), category: "security" },
    metadata: { reason },
  });
}

export async function queueNewDeviceEmail(user: { id: string; email?: string | null; name: string }, details: { device?: string | null; deviceId?: string | null; ip?: string | null }) {
  const email = normalizeEmailAddress(user.email);
  if (!email || user.id.length === 0) return null;
  if (String(process.env.EMAIL_NEW_DEVICE_ALERTS_ENABLED || "true").toLowerCase() === "false") return null;
  const device = String(details.device || "Unknown device").slice(0, 250);
  const ip = String(details.ip || "Unknown IP").slice(0, 80);
  const identity = String(details.deviceId || device);
  const digest = crypto.createHash("sha256").update(`${user.id}|${identity}`).digest("hex").slice(0, 20);
  return queueEmail({
    userId: user.id,
    to: email,
    templateKey: "new_device_login",
    category: "security",
    dedupeKey: `new-device:${user.id}:${digest}`,
    variables: { name: user.name, timestamp: new Date().toISOString(), device, ip, category: "security" },
  });
}

export async function hasSeenDevice(
  userId: string,
  deviceId: string | undefined,
  userAgent: string | undefined,
): Promise<boolean> {
  const cleanDeviceId = String(deviceId || "").trim().toLowerCase();
  const cleanUserAgent = String(userAgent || "").trim();
  if (!cleanDeviceId && !cleanUserAgent) return true;
  const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, userId) });
  if (!user) return true;
  const result = cleanDeviceId
    ? await pool.query<{ exists: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM login_history WHERE user_id = $1 AND success = true AND device_id = $2) AS exists",
      [userId, cleanDeviceId],
    ).catch(() => null)
    : await pool.query<{ exists: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM login_history WHERE user_id = $1 AND success = true AND user_agent = $2) AS exists",
      [userId, cleanUserAgent],
    ).catch(() => null);
  return Boolean(result?.rows?.[0]?.exists);
}
