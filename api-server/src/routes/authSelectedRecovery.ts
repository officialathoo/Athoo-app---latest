import { Router } from "express";
import crypto from "crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { adminBlacklistTable, otpsTable, usersTable } from "@workspace/db/schema";
import { type OtpPurpose } from "../lib/authOtpPolicy";
import { normalizeEmailAddress } from "../lib/emailAuth";
import { logger } from "../lib/logger";
import { reserveAuthenticationOtp } from "../lib/otpReservation";
import { deliverAuthenticationOtp } from "../lib/otpDelivery";
import { signPurposeToken } from "../middlewares/auth";

const router = Router();

const OTP_TTL_SECONDS = Math.max(120, Math.min(900, Number(process.env.OTP_TTL_SECONDS || 600)));
const OTP_RESEND_COOLDOWN_SECONDS = Math.max(30, Math.min(300, Number(process.env.OTP_RESEND_COOLDOWN_SECONDS || 45)));
const OTP_MAX_ATTEMPTS = Math.max(3, Math.min(10, Number(process.env.OTP_MAX_ATTEMPTS || 5)));

function generateOtp(): string {
  return crypto.randomInt(1000, 10000).toString();
}

function generateId(): string {
  return crypto.randomUUID();
}

function hashOtp(phone: string, code: string, purpose: OtpPurpose): string {
  const secret = process.env.OTP_HASH_SECRET?.trim() || process.env.JWT_SECRET?.trim();
  if (!secret) throw new Error("OTP hash secret is not configured");
  return crypto.createHmac("sha256", secret).update(`${purpose}:${phone}:${code}`).digest("hex");
}

function cleanPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  let normalized = "";
  if (digits.startsWith("92") && digits.length === 12) normalized = `0${digits.slice(2)}`;
  else if (digits.startsWith("3") && digits.length === 10) normalized = `0${digits}`;
  else if (digits.startsWith("0") && digits.length === 11) normalized = digits;
  return /^03\d{9}$/.test(normalized) ? normalized : "";
}

function cleanRole(role?: string): "customer" | "provider" | null {
  if (role === "customer" || role === "provider") return role;
  return null;
}

function normalizedEmailCondition(email: string) {
  return sql`lower(trim(${usersTable.email})) = ${email}`;
}

async function isAuthIdentityBlacklisted(phone: string, email?: string | null): Promise<boolean> {
  const identities = [phone, email].filter(Boolean) as string[];
  for (const value of identities) {
    const row = await db.query.adminBlacklistTable.findFirst({
      where: and(eq(adminBlacklistTable.isActive, true), eq(adminBlacklistTable.value, value)),
    });
    if (row) return true;
  }
  return false;
}

function maskedResetPhone(normalizedPhone: string): string {
  return normalizedPhone.length >= 4
    ? "*".repeat(Math.max(0, normalizedPhone.length - 4)) + normalizedPhone.slice(-4)
    : "****";
}

function syntheticPhoneForEmail(email: string): string {
  const digest = crypto.createHash("sha256").update(email).digest("hex");
  return `000${(BigInt(`0x${digest.slice(0, 12)}`) % 10_000_000n).toString().padStart(7, "0")}`;
}

// Must be mounted before authRouter. This preserves the existing verify/reset
// routes, while fixing delivery selection for the password-reset send step.
router.post("/forgot-password/send-otp", async (req, res) => {
  try {
    const { phone, email, identifier, role: rawRole } = req.body;
    const rawInput = String(identifier || phone || email || "").trim();

    if (!rawInput || rawInput.length < 3) {
      return res.status(400).json({ error: "A valid phone number or email address is required" });
    }

    const expectedRole = rawRole === undefined ? null : cleanRole(String(rawRole));
    if (rawRole !== undefined && !expectedRole) {
      return res.status(400).json({
        error: "Select Customer or Provider before requesting a password reset.",
        code: "ROLE_REQUIRED",
      });
    }

    const selectedContact = rawInput.includes("@") ? "email" : "mobile";
    let user: typeof usersTable.$inferSelect | undefined;
    let normalizedPhone: string;

    if (selectedContact === "email") {
      const cleanedEmail = normalizeEmailAddress(rawInput);
      if (!cleanedEmail) {
        return res.status(400).json({ error: "Please enter a valid phone number or email address" });
      }
      user = await db.query.usersTable.findFirst({
        where: and(
          normalizedEmailCondition(cleanedEmail),
          eq(usersTable.emailVerified, true),
          expectedRole ? eq(usersTable.role, expectedRole) : undefined,
        ),
      });
      normalizedPhone = user?.phone || syntheticPhoneForEmail(cleanedEmail);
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

    const code = generateOtp();
    const isDev = process.env.NODE_ENV === "development" && process.env.ALLOW_DEV_OTP_RESPONSE === "true";
    let emailSent = false;
    let whatsappSent = false;
    let smsSent = false;
    let deliveryChannel: string | null = null;
    let otpId: string | null = null;

    if (user) {
      if (await isAuthIdentityBlacklisted(user.phone, user.email)) {
        return res.status(403).json({ error: "This account is suspended. Please contact Athoo Support.", code: "ACCOUNT_SUSPENDED" });
      }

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
    }

    if (user && otpId) {
      const userRole = user.role === "provider" ? "provider" : "customer";
      if (isDev) logger.info(`[auth-otp/reset] phone=${normalizedPhone} code=${code} (expires in 10m)`);

      const otpDelivery = await deliverAuthenticationOtp({
        otpId,
        phone: normalizedPhone,
        code,
        purpose: "password_reset",
        role: userRole,
        expiresMinutes: Math.ceil(OTP_TTL_SECONDS / 60),
        email: selectedContact === "email" && user.emailVerified ? user.email : null,
        userId: user.id,
        userName: user.name,
        deliveryChannels: selectedContact === "email"
          ? ["email"]
          : ["evolution_whatsapp", "whatsapp_cloud", "http_sms"],
      });

      whatsappSent = otpDelivery.whatsappSent;
      emailSent = otpDelivery.emailSent;
      smsSent = otpDelivery.smsSent;
      deliveryChannel = otpDelivery.deliveryChannel;

      if (!isDev && !otpDelivery.delivered && otpId) {
        await db.update(otpsTable).set({ used: true, invalidatedReason: "delivery_failed" }).where(eq(otpsTable.id, otpId));
        logger.warn({ otpId, userId: user.id, selectedContact }, "password reset OTP could not be delivered through the selected channel");
      } else if (otpId) {
        await db.update(otpsTable).set({
          deliveryChannel: isDev && !otpDelivery.delivered ? "development" : deliveryChannel,
          deliveredAt: new Date(),
        }).where(eq(otpsTable.id, otpId));
      }
    }

    const challengeToken = signPurposeToken(
      { userId: `reset-challenge:${normalizedPhone}`, role: "reset", purpose: "password_reset_challenge" },
      "10m",
    );

    return res.json({
      success: true,
      challengeToken,
      expiresInSeconds: OTP_TTL_SECONDS,
      resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      ...(isDev && user ? { code, maskedPhone: maskedResetPhone(normalizedPhone), emailSent, whatsappSent, smsSent, deliveryChannel } : {}),
      message: "If an account matches those details, a reset OTP has been sent.",
    });
  } catch (e) {
    logger.error({ err: e }, "forgot send otp error");
    res.status(500).json({ error: "Failed to send OTP" });
    return;
  }
});

export default router;
