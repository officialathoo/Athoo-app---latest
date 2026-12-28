import assert from "node:assert/strict";
import { after, test } from "node:test";
import { db, pool } from "@workspace/db";
import { usersTable, authSessionsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { loadActiveSessionUser, isSessionActive } from "../../src/lib/session";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());

test("joined PostgreSQL auth read binds account, device, expiry, revocation and current admin MFA", async () => {
  const id = "session-join-ci-account", sessionId = "session-join-ci-session";
  const device = "device-join-ci-00000001";
  await db.insert(usersTable).values({ id, name: "Isolated test", phone: "03000000999", publicId: "CT00999", role: "customer", accountStatus: "active" });
  await db.insert(authSessionsTable).values({ id: sessionId, userId: id, refreshTokenHash: "join-ci-hash", deviceId: device, expiresAt: new Date(Date.now() + 60_000) });
  assert.equal((await loadActiveSessionUser(sessionId, id, device))?.id, id);
  assert.equal(await loadActiveSessionUser(sessionId, id, "wrong-device-00000000"), null);
  assert.equal(await loadActiveSessionUser(sessionId, "other-user", device), null);
  assert.equal(await isSessionActive(sessionId, id, device, "customer"), true);
  await db.update(usersTable).set({ role: "admin" }).where(eq(usersTable.id, id));
  // ADMIN_MFA_REQUIRED=true in isolated CI; a stale customer JWT cannot
  // bypass current admin MFA enrollment.
  assert.equal(await loadActiveSessionUser(sessionId, id, device), null);
  await db.update(authSessionsTable).set({ adminMfaVerifiedAt: new Date() }).where(eq(authSessionsTable.id, sessionId));
  assert.equal((await loadActiveSessionUser(sessionId, id, device))?.role, "admin");
  await db.update(authSessionsTable).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(authSessionsTable.id, sessionId));
  assert.equal(await loadActiveSessionUser(sessionId, id, device), null);
  await db.update(authSessionsTable).set({ expiresAt: new Date(Date.now() + 60_000), revokedAt: new Date() }).where(eq(authSessionsTable.id, sessionId));
  assert.equal(await loadActiveSessionUser(sessionId, id, device), null);
});
