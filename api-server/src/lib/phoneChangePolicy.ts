import crypto from "node:crypto";
import { cleanPhone } from "./authAdmission";
import { hashPhoneCode } from "./accountStepUp";

export const PHONE_CHANGE_TTL_SECONDS = 600;
export const PHONE_CHANGE_RESEND_SECONDS = 60;
export const PHONE_CHANGE_MAX_ATTEMPTS = 5;
export function normalizeNewPhone(value: unknown): string {
  return typeof value === "string" && value.length <= 32 && /^[+\d\s()-]+$/.test(value) ? cleanPhone(value) : "";
}
type Identity = { id: string; phone: string; role: string; password?: string | null; email?: string | null; emailVerified?: boolean | null };
// Bind challenges to a session and the exact credential state, without writing private credentials into the request ID.
function scope(user: Identity, sessionId: string): string {
  return hashPhoneCode(user.id, "phone-change-scope-v2", JSON.stringify([sessionId, user.phone, user.role, user.password, user.email, user.emailVerified]));
}
export function newPhoneChangeId(user: Identity, sessionId: string): string {
  return "pc2:" + scope(user, sessionId) + ":" + crypto.randomUUID();
}
export function isPhoneChangeIdFor(id: string, user: Identity, sessionId: string): boolean {
  return /^pc2:[a-f0-9]{64}:[a-f0-9-]{36}$/.test(id) && id.startsWith("pc2:" + scope(user, sessionId) + ":");
}
export function phoneChangeCodeHash(id: string, phone: string, code: string): string {
  return hashPhoneCode(phone, "phone-change-new-v2:" + id, code);
}
