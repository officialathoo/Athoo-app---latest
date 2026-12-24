import { parsePlainText } from "../lib/contentSecurity.ts";

const fields = {
  label: { min: 1, max: 100 },
  bankName: { min: 0, max: 120 },
  accountTitle: { min: 1, max: 160 },
  accountNumber: { min: 1, max: 70 },
  iban: { min: 0, max: 40 },
  instructions: { min: 0, max: 2000, multiline: true },
} as const;

const externalLink = /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[a-z0-9-]+\.onion\b)/i;

export function paymentAccountTextFields(body: Record<string, unknown>, create: boolean) {
  const values: Partial<Record<keyof typeof fields, string | null>> = {};
  for (const field of Object.keys(fields) as Array<keyof typeof fields>) {
    const rule = fields[field];
    const value = body[field];
    if (value === undefined && (!create || !rule.min)) continue;
    if (value === null && !rule.min) {
      values[field] = null;
      continue;
    }
    const parsed = parsePlainText(value, rule);
    if (parsed === null || externalLink.test(parsed)) return { invalid: field } as const;
    values[field] = parsed || null;
  }
  return { values } as const;
}
