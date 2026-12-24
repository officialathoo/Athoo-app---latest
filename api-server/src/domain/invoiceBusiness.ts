import { parsePlainText } from "../lib/contentSecurity.ts";

const socialHosts = {
  instagram: ["instagram.com", "www.instagram.com"],
  facebook: ["facebook.com", "www.facebook.com"],
  x: ["x.com", "www.x.com", "twitter.com", "www.twitter.com"],
  whatsapp: ["wa.me", "api.whatsapp.com", "www.whatsapp.com"],
} as const;

export type InvoiceBusiness = {
  name: string;
  address: string;
  website: string;
  instagram: string;
  facebook: string;
  x: string;
  whatsapp: string;
};

export const EMPTY_INVOICE_BUSINESS: InvoiceBusiness = {
  name: "", address: "", website: "", instagram: "", facebook: "", x: "", whatsapp: "",
};

function parsePublicLink(value: unknown, allowedHosts?: readonly string[]): string | null {
  const text = parsePlainText(value, { max: 240 });
  if (text == null || text === "") return text;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname) ||
        /\.(?:onion|localhost|local|internal|test|example)$/i.test(url.hostname) ||
        (allowedHosts && !allowedHosts.includes(url.hostname))) return null;
    // Drop URL fragments and avoid putting tracking parameters into PDF text.
    url.hash = "";
    const phone = url.hostname === "api.whatsapp.com" ? url.searchParams.get("phone") : null;
    url.search = "";
    if (phone && /^\d{7,16}$/.test(phone)) url.searchParams.set("phone", phone);
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function parseInvoiceBusiness(input: unknown, current = EMPTY_INVOICE_BUSINESS): InvoiceBusiness | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const next = { ...current };
  for (const key of Object.keys(EMPTY_INVOICE_BUSINESS) as Array<keyof InvoiceBusiness>) {
    if (raw[key] === undefined) continue;
    const result = key === "name" || key === "address"
      ? parsePlainText(raw[key], { max: key === "name" ? 100 : 240, multiline: key === "address" })
      : parsePublicLink(raw[key], key === "website" ? undefined : socialHosts[key]);
    if (result === null) return null;
    if ((key === "name" || key === "address") &&
        /(?:[a-z][a-z0-9+.-]*:\/\/|\b[a-z0-9-]+\.onion\b)/i.test(result)) return null;
    next[key] = result;
  }
  return next;
}
