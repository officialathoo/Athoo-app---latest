/** The existing production API can return an earlier receipt for a duplicate
 * request ID. Do not show a false success for edited financial details, even
 * before the new server-side conflict guard is deployed. */
export function verifyFinancialRetryReceipt(
  duplicate: boolean | undefined,
  receipt: Record<string, unknown> | null | undefined,
  input: Record<string, unknown>,
  fields: readonly string[],
): void {
  if (!duplicate) return;
  const matches = receipt && fields.every(field => (receipt[field] ?? "") === (input[field] ?? ""));
  if (matches) return;
  const error = new Error("This request was previously submitted with different details. Refresh your payment history before submitting another request.");
  throw Object.assign(error, { status: 409, code: "IDEMPOTENCY_CONFLICT" });
}
