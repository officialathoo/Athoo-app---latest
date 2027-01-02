import { adminMfaPolicy } from "./adminMfa";
import { accountUnavailableResponse } from "./authOtpPolicy";
import crypto from "node:crypto";
import { isCommissionRestricted } from "../domain/commissionDeadline";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { authSessionsTable, pushTokensTable, usersTable } from "@workspace/db/schema";
import { signAccessToken } from "../middlewares/auth";
import { disconnectSessions } from "./sessionConnections";

export const ACCESS_TOKEN_TTL = "15m";
export const REFRESH_SESSION_DAYS = 30;

const refreshTokenSecret = process.env.REFRESH_TOKEN_SECRET;
if (!refreshTokenSecret) throw new Error("FATAL: REFRESH_TOKEN_SECRET is required.");
const REFRESH_TOKEN_SECRET: string = refreshTokenSecret;

// Athoo's security policy is intentionally non-optional: one account may have
// exactly one active login session at a time. The database partial unique index
// enforces the same invariant, so application behavior cannot drift by env.
const singleDeviceEnforced = true;

export type SessionMeta = {
  userAgent?: string | null;
  ipAddress?: string | null;
  deviceId?: string | null;
};

function hashToken(token: string): string {
  return crypto.createHmac("sha256", REFRESH_TOKEN_SECRET).update(token).digest("hex");
}

function newRefreshToken(): string {
  return crypto.randomBytes(48).toString("base64url");
}

export function normalizeSessionDeviceId(value: unknown): string | null {
  const normalized = String(value || "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._:-]{15,127}$/.test(normalized) ? normalized : null;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export function lockAccountSessionChanges(tx: Transaction, userId: string) {
  return tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`);
}

export class SessionCredentialsChangedError extends Error {}

export async function createSession(user: any, meta: SessionMeta = {}, refreshDays = REFRESH_SESSION_DAYS, proof?: { passwordHash: string; adminMfaVerified?: boolean } | { verifiedEmail: string; adminMfaVerified?: never }) {
  const sessionId = crypto.randomUUID();
  const refreshToken = newRefreshToken();
  const expiresAt = new Date(Date.now() + refreshDays * 24 * 60 * 60 * 1000);
  const deviceId = normalizeSessionDeviceId(meta.deviceId);
  const now = new Date();

  const replacedSessionIds = await db.transaction(async (tx) => {
    // Serialize concurrent logins for the same account. Together with the
    // partial unique index, this guarantees exactly one active session even
    // when two devices submit credentials at nearly the same moment.
    await lockAccountSessionChanges(tx, String(user.id));
    if (user.role === "admin" && adminMfaPolicy(user.id).required && !proof?.adminMfaVerified) {
      throw new SessionCredentialsChangedError();
    }
    const [current] = await tx.select().from(usersTable).where(eq(usersTable.id, user.id)).for("update");
    if (!current || current.role !== user.role || accountUnavailableResponse(current) ||
        current.phone !== user.phone) {
      throw new SessionCredentialsChangedError("Account changed before sign-in finished");
    }
    if (proof && "verifiedEmail" in proof) {
      if (!current.emailVerified || current.email?.trim().toLowerCase() !== proof.verifiedEmail) {
        throw new SessionCredentialsChangedError("Verified email changed before sign-in finished");
      }
    } else if (proof && current.password !== proof.passwordHash) {
      throw new SessionCredentialsChangedError("Credentials changed before sign-in finished");
    }
    let replacedIds: string[] = [];
    if (singleDeviceEnforced) {
      const revoked = await tx
        .update(authSessionsTable)
        .set({ revokedAt: now, revokeReason: "replaced_by_new_login" })
        .where(and(eq(authSessionsTable.userId, user.id), isNull(authSessionsTable.revokedAt)))
        .returning({ id: authSessionsTable.id });
      replacedIds = revoked.map((row) => row.id);

      // Until the newly signed-in app instance registers its own Expo token,
      // never keep delivering private notifications to the previous device.
      await tx.delete(pushTokensTable).where(eq(pushTokensTable.userId, user.id));
      await tx
        .update(usersTable)
        .set({ expoPushToken: null, updatedAt: now })
        .where(eq(usersTable.id, user.id));
    }

    await tx.insert(authSessionsTable).values({
      id: sessionId,
      userId: user.id,
      refreshTokenHash: hashToken(refreshToken),
      userAgent: meta.userAgent ?? null,
      ipAddress: meta.ipAddress ?? null,
      deviceId,
      expiresAt,
      adminMfaVerifiedAt: proof?.adminMfaVerified ? now : null,
    });
    return replacedIds;
  });

  if (singleDeviceEnforced) {
    disconnectSessions(replacedSessionIds, "replaced_by_new_login");
  }

  return {
    token: signAccessToken(user, sessionId),
    refreshToken,
    expiresInSeconds: 15 * 60,
    refreshExpiresAt: expiresAt.toISOString(),
    replacedSessionCount: replacedSessionIds.length,
    singleDeviceEnforced,
  };
}

export async function rotateSession(refreshToken: string, meta: SessionMeta = {}) {
  const now = new Date();
  const currentHash = hashToken(refreshToken);
  const requestedDeviceId = normalizeSessionDeviceId(meta.deviceId);
  const current = await db.query.authSessionsTable.findFirst({
    where: and(
      eq(authSessionsTable.refreshTokenHash, currentHash),
      isNull(authSessionsTable.revokedAt),
      gt(authSessionsTable.expiresAt, now),
    ),
  });
  if (!current) return null;

  if (current.deviceId && current.deviceId !== requestedDeviceId) {
    await revokeSession(current.id, "device_identity_mismatch");
    return null;
  }

  const nextRefreshToken = newRefreshToken();
  const [session] = await db
    .update(authSessionsTable)
    .set({
      refreshTokenHash: hashToken(nextRefreshToken),
      lastUsedAt: now,
      userAgent: meta.userAgent ?? null,
      ipAddress: meta.ipAddress ?? null,
      deviceId: current.deviceId || requestedDeviceId,
    })
    .where(and(
      eq(authSessionsTable.id, current.id),
      eq(authSessionsTable.refreshTokenHash, currentHash),
      isNull(authSessionsTable.revokedAt),
      gt(authSessionsTable.expiresAt, now),
    ))
    .returning();
  if (!session) return null;

  const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, session.userId) });
  if (!user || (user.isBlocked && !isCommissionRestricted(user)) || user.isDeactivated || user.accountStatus === "deleted") {
    await revokeSession(session.id, "account_unavailable");
    return null;
  }
  if (user.role === "admin" && adminMfaPolicy(user.id).required && !session.adminMfaVerifiedAt) {
    await revokeSession(session.id, "admin_mfa_required");
    return null;
  }
  return {
    token: signAccessToken(user, session.id),
    refreshToken: nextRefreshToken,
    expiresInSeconds: 15 * 60,
    refreshExpiresAt: session.expiresAt.toISOString(),
    user,
  };
}

function activeSessionCondition(sessionId: string, userId: string) {
  return and(
    eq(authSessionsTable.id, sessionId),
    eq(authSessionsTable.userId, userId),
    isNull(authSessionsTable.revokedAt),
    gt(authSessionsTable.expiresAt, new Date()),
  );
}

function sessionDeviceAndMfaAllowed(row: { adminMfaVerifiedAt: Date | null; deviceId: string | null }, userId: string, deviceId: unknown, role?: string) {
  if (role === "admin" && adminMfaPolicy(userId).required && !row.adminMfaVerifiedAt) return false;
  return !row.deviceId || row.deviceId === normalizeSessionDeviceId(deviceId);
}

export async function isSessionActive(sessionId: string, userId: string, deviceId?: unknown, role?: string): Promise<boolean> {
  const row = await db.query.authSessionsTable.findFirst({
    where: activeSessionCondition(sessionId, userId),
    columns: { adminMfaVerifiedAt: true, deviceId: true },
  });
  return !!row && sessionDeviceAndMfaAllowed(row, userId, deviceId, role);
}

/** One parameterized SQL read for the current account and live session.
 * Do not cache: logout, MFA enrollment, blocks and permissions must be
 * effective immediately. Device and MFA checks use the current DB role. */
export async function loadActiveSessionUser(sessionId: string, userId: string, deviceId?: unknown) {
  const [row] = await db.select({
    user: {
      id: usersTable.id, role: usersTable.role, adminRole: usersTable.adminRole,
      adminPermissions: usersTable.adminPermissions, accountStatus: usersTable.accountStatus,
      isBlocked: usersTable.isBlocked, blockedReason: usersTable.blockedReason,
      isDeactivated: usersTable.isDeactivated, inactivityState: usersTable.inactivityState,
      pendingCommission: usersTable.pendingCommission,
    },
    session: { adminMfaVerifiedAt: authSessionsTable.adminMfaVerifiedAt, deviceId: authSessionsTable.deviceId },
  }).from(authSessionsTable)
    .innerJoin(usersTable, eq(authSessionsTable.userId, usersTable.id))
    .where(activeSessionCondition(sessionId, userId))
    .limit(1);
  if (!row || !sessionDeviceAndMfaAllowed(row.session, userId, deviceId, row.user.role)) return null;
  return row.user;
}

export async function lockActiveSession(tx: Transaction, sessionId: string, userId: string): Promise<boolean> {
  const [session] = await tx
    .select({ id: authSessionsTable.id })
    .from(authSessionsTable)
    .where(activeSessionCondition(sessionId, userId))
    .for("update");
  return Boolean(session);
}

export async function logoutSession(
  sessionId: string,
  userId: string,
  _deviceId: string | null,
  allDevices: boolean,
) {
  const reason = allDevices ? "logout_all" : "logout";
  const revokedIds = await db.transaction(async (tx) => {
    // Token registration and session replacement acquire this row before they
    // touch push ownership. A request that already passed middleware must
    // still acquire a live session here before it can mutate anything.
    await lockAccountSessionChanges(tx, userId);
    if (!await lockActiveSession(tx, sessionId, userId)) return [];

    const revoked = await tx
      .update(authSessionsTable)
      .set({ revokedAt: new Date(), revokeReason: reason })
      .where(and(
        eq(authSessionsTable.userId, userId),
        isNull(authSessionsTable.revokedAt),
        allDevices ? undefined : eq(authSessionsTable.id, sessionId),
      ))
      .returning({ id: authSessionsTable.id });

    // Single-device policy: no registration can outlive its only session.
    await tx.delete(pushTokensTable).where(eq(pushTokensTable.userId, userId));
    await tx.update(usersTable)
      .set({ expoPushToken: null, biometricEnabled: false, updatedAt: new Date() })
      .where(eq(usersTable.id, userId));

    return revoked.map((session) => session.id);
  });

  if (revokedIds.length) disconnectSessions(revokedIds, reason);
}

/** All account-wide security mutations acquire the account advisory lock
 * before changing sessions or push ownership. Return exactly the revoked
 * session IDs so a login that commits afterward cannot lose its socket. */
export async function revokeAccountSessionsInTransaction(tx: Transaction, userId: string, reason: string): Promise<string[]> {
  const now = new Date();
  const revoked = await tx.update(authSessionsTable)
    .set({ revokedAt: now, revokeReason: reason })
    .where(and(eq(authSessionsTable.userId, userId), isNull(authSessionsTable.revokedAt)))
    .returning({ id: authSessionsTable.id });
  await clearRevokedDeviceOwnership(tx, userId, now);
  return revoked.map(row => row.id);
}

async function clearRevokedDeviceOwnership(tx: Transaction, userId: string, now: Date) {
  await tx.delete(pushTokensTable).where(eq(pushTokensTable.userId, userId));
  await tx.update(usersTable).set({ expoPushToken: null, biometricEnabled: false, updatedAt: now })
    .where(eq(usersTable.id, userId));
}

export async function revokeSession(sessionId: string, reason = "logout") {
  const owner = await db.query.authSessionsTable.findFirst({
    where: eq(authSessionsTable.id, sessionId), columns: { userId: true },
  });
  if (!owner) return;
  const revoked = await db.transaction(async tx => {
    await lockAccountSessionChanges(tx, owner.userId);
    const [row] = await tx.update(authSessionsTable)
      .set({ revokedAt: new Date(), revokeReason: reason })
      .where(and(eq(authSessionsTable.id, sessionId), eq(authSessionsTable.userId, owner.userId), isNull(authSessionsTable.revokedAt)))
      .returning({ id: authSessionsTable.id });
    // A stale refresh from a replaced device must never clear the new device.
    if (!row) return [];
    await clearRevokedDeviceOwnership(tx, owner.userId, new Date());
    return [row.id];
  });
  disconnectSessions(revoked, reason);
}

export async function revokeAllUserSessions(userId: string, reason: string) {
  const revoked = await db.transaction(async tx => {
    await lockAccountSessionChanges(tx, userId);
    return revokeAccountSessionsInTransaction(tx, userId, reason);
  });
  disconnectSessions(revoked, reason);
}

export function validNewAccountPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && Buffer.byteLength(value, "utf8") <= 72;
}

/** Password proof was compared outside the transaction. Re-check its exact
 * hash and the live session under the same lock before changing credentials.
 * Password and push/session revocation commit together or not at all. */
export async function commitAccountPasswordChange(input: {
  userId: string; sessionId: string; expectedPassword: string | null; passwordHash: string;
}): Promise<boolean> {
  const result = await db.transaction(async tx => {
    await lockAccountSessionChanges(tx, input.userId);
    if (!await lockActiveSession(tx, input.sessionId, input.userId)) return null;
    const [current] = await tx.select().from(usersTable)
      .where(eq(usersTable.id, input.userId)).for("update");
    if (!current || (current.password ?? null) !== input.expectedPassword || accountUnavailableResponse(current)) return null;
    await tx.update(usersTable).set({ password: input.passwordHash, updatedAt: new Date() })
      .where(eq(usersTable.id, input.userId));
    return revokeAccountSessionsInTransaction(tx, input.userId, "password_changed");
  });
  if (!result) return false;
  disconnectSessions(result, "password_changed");
  return true;
}
