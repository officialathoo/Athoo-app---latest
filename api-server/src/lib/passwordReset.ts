import { db } from "@workspace/db";
import { authSessionsTable, otpsTable, usersTable } from "@workspace/db/schema";
import { and, eq, isNull, or } from "drizzle-orm";

interface PasswordResetGrant {
  otpId: string;
  userId: string;
  phone: string;
  role: string;
  passwordHash: string;
}

export async function commitPasswordReset(grant: PasswordResetGrant): Promise<boolean> {
  return db.transaction(async (tx) => {
    const now = new Date();
    const [claimed] = await tx.update(otpsTable)
      .set({ invalidatedReason: "password_reset_completed" })
      .where(and(
        eq(otpsTable.id, grant.otpId),
        eq(otpsTable.phone, grant.phone),
        eq(otpsTable.purpose, "password_reset"),
        or(eq(otpsTable.role, grant.role), isNull(otpsTable.role)),
        eq(otpsTable.used, true),
        eq(otpsTable.invalidatedReason, "verified"),
      ))
      .returning({ id: otpsTable.id });
    if (!claimed) return false;

    const [updatedUser] = await tx.update(usersTable)
      .set({ password: grant.passwordHash, biometricEnabled: false, updatedAt: now })
      .where(and(eq(usersTable.id, grant.userId), eq(usersTable.phone, grant.phone), eq(usersTable.role, grant.role)))
      .returning({ id: usersTable.id });
    if (!updatedUser) throw new Error("Password reset account changed before the update");

    await tx.update(authSessionsTable)
      .set({ revokedAt: now, revokeReason: "password_reset" })
      .where(and(eq(authSessionsTable.userId, grant.userId), isNull(authSessionsTable.revokedAt)));
    return true;
  });
}
