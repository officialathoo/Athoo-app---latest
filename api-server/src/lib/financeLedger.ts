import { db } from "@workspace/db";
import { financeLedgerTable } from "@workspace/db/schema";

export type FinanceTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class FinanceLedgerConflictError extends Error {
  constructor() {
    super("A ledger entry already exists for this payment. Reconcile the existing record before processing.");
  }
}

// The source status transition and ledger insertion must share a transaction.
// A duplicate ledger reference when the source was still pending/approved is
// inconsistent state, not an idempotent success: never deduct or settle again.
export async function recordFinanceLedgerEntry(tx: FinanceTx, entry: typeof financeLedgerTable.$inferInsert) {
  const inserted = await tx.insert(financeLedgerTable).values(entry)
    .onConflictDoNothing({ target: [financeLedgerTable.referenceType, financeLedgerTable.referenceId] })
    .returning({ id: financeLedgerTable.id });
  if (inserted.length !== 1) throw new FinanceLedgerConflictError();
}

export function isUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; cause?: { code?: unknown } };
  return e.code === "23505" || e.cause?.code === "23505";
}
