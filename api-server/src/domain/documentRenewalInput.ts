import { parsePlainText } from "../lib/contentSecurity.ts";

export function renewalBody(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

export function renewalFields(value: unknown) {
  if (!renewalBody(value)) return null;
  const documentType = parsePlainText(value.documentType, { min: 1, max: 30 });
  const url = parsePlainText(value.url, { min: 1, max: 1040 });
  const label = parsePlainText(value.label ?? "", { max: 120 });
  // Dates remain optional according to the existing per-document validity rules.
  if (documentType === null || url === null || label === null ||
      [value.issuedAt, value.expiresAt].some(v => v != null && typeof v !== "string") ||
      (value.expiryNotApplicable != null && typeof value.expiryNotApplicable !== "boolean" &&
        value.expiryNotApplicable !== "true" && value.expiryNotApplicable !== "false")) return null;
  return { documentType, url, label: label || null, issuedAt: value.issuedAt, expiresAt: value.expiresAt, expiryNotApplicable: value.expiryNotApplicable };
}

const STATUSES = ["pending", "approved", "rejected", "cancelled", "all"];
function positiveInt(value: unknown, fallback: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d{1,8}$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}
export function renewalQuery(query: Record<string, unknown>) {
  const status = query.status === undefined ? "pending" : query.status;
  const page = positiveInt(query.page, 1);
  const requestedLimit = positiveInt(query.limit, 25);
  const providerId = parsePlainText(query.provider ?? "", { max: 128 });
  if (typeof status !== "string" || !STATUSES.includes(status) || page === null || requestedLimit === null || providerId === null) return null;
  const limit = Math.min(100, requestedLimit);
  const offset = (page - 1) * limit;
  if (offset > 1_000_000) return null;
  return { status, page, limit, offset, providerId };
}

export function renewalReview(value: unknown) {
  if (!renewalBody(value) || (value.status !== "approved" && value.status !== "rejected")) return null;
  const note = parsePlainText(value.rejectionNote ?? "", { min: value.status === "rejected" ? 3 : 0, max: 4000, multiline: true });
  return note === null ? null : { decision: value.status, note };
}
