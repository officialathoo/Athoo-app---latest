import crypto from "node:crypto";

const PREFIX = "reset-challenge-v2:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AAD = Buffer.from("athoo:password-reset-challenge:v2");
const ENVELOPE_BYTES = 12 + 16 + 36;

function key(secret = process.env.OTP_HASH_SECRET?.trim() || process.env.JWT_SECRET?.trim()): Buffer {
  if (!secret) throw new Error("Reset challenge secret is not configured");
  return crypto.createHmac("sha256", secret).update(AAD).digest();
}

// Identical fixed-size, randomized envelopes for actual OTPs and decoys. A
// signed JWT is not encrypted: never place the phone, email, or stable OTP
// identifier in its visible claims. No decoy DB rows or raw PII are required.
export function sealResetChallenge(otpId?: string | null, secret?: string): string {
  const id = otpId && UUID.test(otpId) ? otpId : crypto.randomUUID();
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(secret), nonce);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(id, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function isSealedResetChallenge(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function openResetChallenge(value: string, secret?: string): string | null {
  if (!isSealedResetChallenge(value)) return null;
  const encoded = value.slice(PREFIX.length);
  if (!/^[A-Za-z0-9_-]{86}$/.test(encoded)) return null;
  try {
    const envelope = Buffer.from(encoded, "base64url");
    if (envelope.length !== ENVELOPE_BYTES || envelope.toString("base64url") !== encoded) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key(secret), envelope.subarray(0, 12));
    decipher.setAAD(AAD);
    decipher.setAuthTag(envelope.subarray(12, 28));
    const id = Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString("utf8");
    return UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

export const GENERIC_RESET_CODE_ERROR = {
  error: "Invalid or expired verification code. Please check the code or request a new one.",
  code: "OTP_INVALID",
};

export const GENERIC_PASSWORD_LOGIN_ERROR = {
  error: "Incorrect email/phone or password. Check your details, or use OTP sign-in.",
  code: "INVALID_CREDENTIALS",
};
