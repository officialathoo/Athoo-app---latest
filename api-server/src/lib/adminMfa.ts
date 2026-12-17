import { createHmac, timingSafeEqual } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const PERIOD_SECONDS = 30;

export function decodeAdminTotpSecret(value: unknown): Buffer | null {
  if (typeof value !== "string" || !/^[A-Z2-7]{32,104}$/i.test(value)) return null;
  let buffer = 0;
  let bits = 0;
  const decoded: number[] = [];
  for (const char of value.toUpperCase()) {
    buffer = (buffer << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      decoded.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return buffer === 0 && decoded.length >= 20 ? Buffer.from(decoded) : null;
}

export function adminMfaPolicy(userId: string, env: NodeJS.ProcessEnv = process.env) {
  const globalRequired = env.ADMIN_MFA_REQUIRED?.trim().toLowerCase() === "true";
  try {
    const seeds: unknown = JSON.parse(env.ADMIN_TOTP_SECRETS_JSON || "{}");
    if (!seeds || typeof seeds !== "object" || Array.isArray(seeds)) throw new Error();
    if (!Object.hasOwn(seeds, userId)) return { required: globalRequired, secret: null };
    return { required: true, secret: decodeAdminTotpSecret((seeds as Record<string, unknown>)[userId]) };
  } catch {
    // A malformed enrollment mapping must never silently disable MFA.
    return { required: true, secret: null };
  }
}

export function matchAdminTotpStep(value: unknown, secret: Buffer, now = Date.now()): number | null {
  if (typeof value !== "string" || !/^\d{6}$/.test(value)) return null;
  const code = Buffer.from(value);
  const current = Math.floor(now / (PERIOD_SECONDS * 1000));
  for (const step of [current, current - 1, current + 1]) {
    if (step < 0) continue;
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = createHmac("sha1", secret).update(counter).digest();
    const offset = digest[digest.length - 1] & 0xf;
    const expected = ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
    if (timingSafeEqual(code, Buffer.from(expected))) return step;
  }
  return null;
}
