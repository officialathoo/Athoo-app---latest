import { parsePlainText } from "../lib/contentSecurity";

export const LEAD_TYPES = ["customer", "provider", "contact"] as const;
export const LEAD_STATUSES = ["new", "contacted", "converted", "not_interested", "duplicate", "archived"] as const;
export const isPlainBody = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function parseLeadInput(raw: unknown) {
  if (!isPlainBody(raw)) return null;
  const type = raw.type;
  if (typeof type !== "string" || !(LEAD_TYPES as readonly string[]).includes(type)) return null;
  const name = parsePlainText(raw.name, { min: 1, max: 160 });
  const phoneText = parsePlainText(raw.phone, { min: 1, max: 40 });
  if (!name || !phoneText || !/^\+?[0-9() -]+$/.test(phoneText)) return null;
  let phone = phoneText.replace(/[() -]/g, "");
  if (!/^\+?\d{7,15}$/.test(phone)) return null;
  // Canonicalize the recognized Pakistani mobile forms without changing other international numbers.
  if (/^(?:\+92|0092|92)3\d{9}$/.test(phone)) phone = "0" + phone.slice(-10);
  const email = parsePlainText(raw.email ?? "", { max: 254 });
  const message = parsePlainText(raw.message ?? "", { max: 4000, multiline: true });
  const service = parsePlainText(raw.service ?? "", { max: 160 });
  const city = parsePlainText(raw.city ?? "", { max: 160 });
  const source = parsePlainText(raw.source ?? "", { max: 80 });
  if (email === null || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) || message === null || service === null || city === null || source === null) return null;
  return { type, name, phone, email: email.toLowerCase() || null, message: message || null, service: service || null, city: city || null, source: source || "website" };
}

export function leadPhoneVariants(phone: string) {
  return /^03\d{9}$/.test(phone) ? [phone, "+92"+phone.slice(1), "0092"+phone.slice(1), "92"+phone.slice(1)] : [phone];
}

function utcDay(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0,10) === value ? date : null;
}
function unsigned(value: unknown, fallback: number, maximum: number): number | null {
  if (value === undefined || value === "") return fallback;
  if (typeof value !== "string" || !/^\d{1,9}$/.test(value)) return null;
  return Math.min(Number(value), maximum);
}
export function parseLeadQuery(raw: Record<string, unknown>) {
  const type = raw.type ?? "all", status = raw.status ?? "all";
  if (typeof type !== "string" || (type !== "all" && !(LEAD_TYPES as readonly string[]).includes(type))) return null;
  if (typeof status !== "string" || (status !== "all" && !(LEAD_STATUSES as readonly string[]).includes(status))) return null;
  const search = parsePlainText(raw.search ?? "", { max: 160 });
  const limit = unsigned(raw.limit, 50, 200), offset = unsigned(raw.offset, 0, 1_000_000);
  const from = raw.from === undefined || raw.from === "" ? undefined : utcDay(raw.from);
  const to = raw.to === undefined || raw.to === "" ? undefined : utcDay(raw.to);
  if (search === null || limit === null || limit === 0 || offset === null || from === null || to === null || (from && to && from > to)) return null;
  // Inclusive date-only upper end, with a half-open SQL interval.
  const toExclusive = to && new Date(to.valueOf() + 86400000);
  return { type, status, search, limit, offset, from, toExclusive };
}
export const escapeLeadSearch = (search: string) => "%" + search.replace(/[\\%_]/g, "\\$&") + "%";
