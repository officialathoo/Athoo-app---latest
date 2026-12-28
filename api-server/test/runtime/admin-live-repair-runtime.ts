import assert from "node:assert/strict";
import { after, test } from "node:test";
import { db, pool } from "@workspace/db";
import { adminNotificationsTable } from "@workspace/db/schema";
import { eq, and } from "drizzle-orm";
import { adminNotificationVisibility, persistAdminNotification } from "../../src/lib/adminNotifications";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());

test("durable operations alerts are idempotent, transactional, and permission-scoped", async () => {
  const base = { title: "Isolated alert", message: "Fixture only", type: "refund", link: "/admin/refunds" };
  const rows = await Promise.all(Array.from({ length: 20 }, () => persistAdminNotification(db, base, "ci-admin-live-refund")));
  const inserted = rows.filter(Boolean);
  assert.equal(inserted.length, 1);
  const id = inserted[0]!.id;
  const master = { userId: "ci-master", role: "admin", adminRole: "super_admin", adminPermissions: [] };
  const limited = { userId: "ci-limited", role: "admin", adminRole: "custom", adminPermissions: ["notifications.read"] };
  const finance = { ...limited, adminPermissions: ["notifications.read", "finance.read"] };
  const visible = (admin: typeof master, notificationId: string) =>
    db.select().from(adminNotificationsTable).where(and(eq(adminNotificationsTable.id, notificationId), adminNotificationVisibility(admin)));
  assert.equal((await visible(master, id)).length, 1);
  assert.equal((await visible(limited, id)).length, 0);
  assert.equal((await visible(finance, id)).length, 1);
  const target = (await persistAdminNotification(db, { ...base, targetAdminId: master.userId }, "ci-admin-target"))!;
  assert.equal((await visible(finance, target.id)).length, 0);
  assert.equal((await visible(master, target.id)).length, 1);
  let rolledBackId = "";
  await assert.rejects(db.transaction(async tx => {
    rolledBackId = (await persistAdminNotification(tx, base, "ci-admin-rollback"))!.id;
    throw new Error("intentional rollback");
  }), /intentional rollback/);
  assert.equal((await db.select().from(adminNotificationsTable).where(eq(adminNotificationsTable.id, rolledBackId))).length, 0);
});
