/** Compare only immutable, canonical request fields. A matching retry returns
 * its original record; a different payload under the same request ID is a
 * conflict, never a successful submission of the changed amount/evidence. */
export function sameFinancialRequest<T extends Record<string, unknown>>(existing: Record<string, unknown>, input: T, fields: readonly (keyof T)[]): boolean {
  return fields.every(field => {
    const old = existing[String(field)];
    const next = input[field];
    if (typeof next === "number") return typeof old === "number" && old === next;
    return (old ?? "") === (next ?? "");
  });
}
