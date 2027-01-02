import crypto from "node:crypto";
import { db } from "@workspace/db";
import { paymentAccountsTable, commissionPaymentsTable, auditLogTable } from "@workspace/db/schema";
import { eq, sql } from "drizzle-orm";
import type { FinanceTx } from "./financeLedger";

export class PaymentAccountError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type FinanceAdmin = { id: string; name: string; ip: string | null };
type Account = typeof paymentAccountsTable.$inferSelect;
type AccountPatch = Partial<Pick<Account, "label" | "bankName" | "accountTitle" | "accountNumber" | "iban" | "instructions" | "qrCodeUrl" | "isActive" | "sortOrder">>;

// PATCH and DELETE must share the same lock; otherwise two admins can both
// see two active accounts and independently deactivate the last two.
async function lockAccountConfiguration(tx: FinanceTx) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('athoo-payment-account-removal'))`);
}

async function checkLastActive(tx: FinanceTx, account: Account) {
  if (account.isActive && (await tx.$count(paymentAccountsTable, eq(paymentAccountsTable.isActive, true))) <= 1) {
    throw new PaymentAccountError(409, "Activate another payment account before removing the last active account.");
  }
}

async function writeAudit(tx: FinanceTx, admin: FinanceAdmin, action: string, accountId: string, details?: Record<string, unknown>) {
  await tx.insert(auditLogTable).values({
    id: crypto.randomUUID(), adminId: admin.id, adminName: admin.name,
    action, target: "payment_account", targetId: accountId, details, ip: admin.ip,
  });
}

export async function createPaymentAccount(input: typeof paymentAccountsTable.$inferInsert, admin: FinanceAdmin) {
  return db.transaction(async (tx) => {
    await lockAccountConfiguration(tx);
    const [created] = await tx.insert(paymentAccountsTable).values(input).returning();
    await writeAudit(tx, admin, "payment_account.create", created.id);
    return created;
  });
}

export async function updatePaymentAccount(accountId: string, patch: AccountPatch, admin: FinanceAdmin) {
  return db.transaction(async (tx) => {
    await lockAccountConfiguration(tx);
    const [account] = await tx.select().from(paymentAccountsTable).where(eq(paymentAccountsTable.id, accountId)).for("update");
    if (!account) throw new PaymentAccountError(404, "Account not found");
    if (patch.isActive === false) await checkLastActive(tx, account);
    const [updated] = await tx.update(paymentAccountsTable).set({ ...patch, updatedAt: new Date() })
      .where(eq(paymentAccountsTable.id, accountId)).returning();
    await writeAudit(tx, admin, "payment_account.update", accountId, {
      before: { isActive: account.isActive, sortOrder: account.sortOrder },
      after: { isActive: updated.isActive, sortOrder: updated.sortOrder },
      // Field names are sufficient for traceability; account numbers and IBAN
      // must not be duplicated into the general audit feed.
      changedFields: Object.keys(patch),
    });
    return updated;
  });
}

export async function removePaymentAccount(accountId: string, admin: FinanceAdmin) {
  return db.transaction(async (tx) => {
    await lockAccountConfiguration(tx);
    const [account] = await tx.select().from(paymentAccountsTable)
      .where(eq(paymentAccountsTable.id, accountId)).for("update");
    if (!account) return { success: true, duplicate: true, outcome: "deleted" } as const;
    await checkLastActive(tx, account);
    const used = (await tx.$count(commissionPaymentsTable, eq(commissionPaymentsTable.accountId, account.id))) > 0;
    if (used && !account.isActive) return { success: true, duplicate: true, outcome: "deactivated" } as const;
    if (used) await tx.update(paymentAccountsTable).set({ isActive: false, updatedAt: new Date() }).where(eq(paymentAccountsTable.id, account.id));
    else await tx.delete(paymentAccountsTable).where(eq(paymentAccountsTable.id, account.id));
    await writeAudit(tx, admin, used ? "payment_account.deactivate" : "payment_account.delete", account.id);
    return { success: true, duplicate: false, outcome: used ? "deactivated" : "deleted" } as const;
  });
}
