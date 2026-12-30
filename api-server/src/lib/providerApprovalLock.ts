import type { db } from "@workspace/db";
import { usersTable } from "@workspace/db/schema";
import { and, eq, sql } from "drizzle-orm";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// One provider row serializes creation and review of all approval requests.
// Readers outside this transaction must not supply the service array or old rate.
export async function lockProviderApproval(tx: Transaction, providerId: string) {
  await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
  const [provider] = await tx.select({
    id: usersTable.id, name: usersTable.name, role: usersTable.role,
    services: usersTable.services, ratePerHour: usersTable.ratePerHour,
    verificationStatus: usersTable.verificationStatus, isBlocked: usersTable.isBlocked,
    isDeactivated: usersTable.isDeactivated, accountStatus: usersTable.accountStatus,
  }).from(usersTable).where(and(eq(usersTable.id, providerId), eq(usersTable.role, "provider"))).for("update");
  return provider;
}
