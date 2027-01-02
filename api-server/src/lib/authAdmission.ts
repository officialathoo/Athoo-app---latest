import { ipKeyGenerator, type Options } from "express-rate-limit";

// Keep quota normalization aligned with the identity lookup. Never use arbitrary
// identifiers as unbounded quota material, or trust caller-supplied device IDs.
export function cleanPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  let normalized = "";
  if (digits.startsWith("92") && digits.length === 12) normalized = `0${digits.slice(2)}`;
  else if (digits.startsWith("3") && digits.length === 10) normalized = `0${digits}`;
  else if (digits.startsWith("0") && digits.length === 11) normalized = digits;
  return /^03\d{9}$/.test(normalized) ? normalized : "";
}

export function canonicalAuthIdentity(value: unknown): string {
  if (typeof value !== "string" || value.length > 320) return "";
  const trimmed = value.trim().toLowerCase();
  return trimmed.includes("@") ? trimmed : cleanPhone(trimmed) || trimmed;
}

export function authIdentityQuotaKey(prefix: string, identity: string, ip: string): string {
  const cleanIdentity = identity.trim().toLowerCase();
  if (cleanIdentity) return `${prefix}:${cleanIdentity}`;
  return `${prefix}:ip:${ipKeyGenerator(ip)}`;
}

export function validPasswordLogin(body: unknown): body is { identifier: string; password: string; role?: string; mfaCode?: unknown } {
  if (!body || typeof body !== "object") return false;
  const { identifier, password } = body as Record<string, unknown>;
  // Do not trim or transform a password; preserve existing bcrypt semantics.
  return typeof identifier === "string" && identifier.trim().length > 0 && identifier.length <= 320
    && typeof password === "string" && password.length > 0 && password.length <= 1024;
}

// A shared coarse quota on credential entry and OTP issuance catches rotating
// identities before parsing payloads, without throttling normal session refresh.
export const AUTH_ADMISSION_PATHS = [
  "/api/auth/login", "/api/auth/admin-login", "/api/auth/register",
  "/api/auth/send-otp", "/api/auth/verify-otp",
  "/api/auth/email/send-otp", "/api/auth/email/verify-otp",
  "/api/auth/email/verification/send", "/api/auth/email/verification/verify",
  "/api/auth/forgot-password/send-otp", "/api/auth/forgot-password/verify-otp",
  "/api/auth/forgot-password/reset",
] as const;


export function authAdmissionOptions(max: number): Partial<Options> {
  return {
    windowMs: 15 * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: req => req.method !== "POST",
    message: { error: "Too many sign-in or verification requests. Please wait and try again.", code: "RATE_LIMITED" },
  };
}
