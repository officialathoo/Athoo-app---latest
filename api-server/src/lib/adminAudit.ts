import { randomUUID } from "node:crypto";
import { auditLogTable, usersTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import type { FinanceTx } from "./financeLedger";
import type { AuthRequest } from "../middlewares/auth";

export async function persistAdminAction(
  executor: Pick<FinanceTx, "query" | "insert">,
  req: AuthRequest,
  action: string,
  target?: string,
  targetId?: string,
  details?: Record<string, unknown>,
) {
  const admin = await executor.query.usersTable.findFirst({
    where: eq(usersTable.id, req.user!.userId), columns: { name: true, adminRole: true },
  });
  await executor.insert(auditLogTable).values({
    id: randomUUID(), adminId: req.user!.userId, adminName: admin?.name || "Admin",
    adminRole: admin?.adminRole || req.user!.adminRole, action, target, targetId,
    details: details || null, ip: req.ip || req.socket?.remoteAddress || null,
  });
}
