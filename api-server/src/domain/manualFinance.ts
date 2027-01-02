/** Direct manual settlement needs a stable caller reference to prevent retries
 * from reducing the same outstanding balance twice. Existing evidence-based
 * commission approval uses its own reference and remains unchanged. */
export function parseManualCommissionPayment(body: unknown, idempotencyKey: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  const value = input.amount;
  const amount = typeof value === "number" ? value : typeof value === "string" && /^\d{1,10}$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 2147483647) return null;
  const validRef = (ref: unknown): ref is string => typeof ref === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(ref);
  const reference = idempotencyKey ?? input.paymentReference;
  if (!validRef(reference) || (input.paymentReference != null && (!validRef(input.paymentReference) || input.paymentReference !== reference))) return null;
  return { amount, reference };
}
