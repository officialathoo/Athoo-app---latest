import { adminMfaPolicy } from "./adminMfa";
import { accountUnavailableResponse } from "./authOtpPolicy";
import crypto from "node:crypto";
import { isCommissionRestricted } from "../domain/commissionDeadline";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { authSessionsTable, pushTokensTable, usersTable } from "@workspace/db/schema";
import { signAccessToken } from "../middlewares/auth";
import { disconnectSessions, disconnectUserSessions } from "./sessionConnections";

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
    if (proof && "verifiedEmail" in proof) {
      const [current] = await tx.select().from(usersTable).where(eq(usersTable.id, user.id)).for("update");
      if (!current || current.role !== user.role || !current.emailVerified ||
          current.email?.trim().toLowerCase() !== proof.verifiedEmail || accountUnavailableResponse(current)) {
        throw new SessionCredentialsChangedError("Verified email changed before sign-in finished");
      }
    } else if (proof) {
      const current = await tx.query.usersTable.findFirst({
        where: and(eq(usersTable.id, user.id), eq(usersTable.role, user.role), eq(usersTable.password, proof.passwordHash)),
        columns: { id: true },
      });
      if (!current) throw new SessionCredentialsChangedError("Credentials changed before sign-in finished");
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
    disconnectUserSessions(user.id, sessionId, "replaced_by_new_login");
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
  deviceId: string | null,
  allDevices: boolean,
) {
  const reason = allDevices ? "logout_all" : "logout";
  const revokedIds = await db.transaction(async (tx) => {
    // Token registration and session replacement acquire this row before they
    // touch push ownership. A request that already passed middleware must
    // still acquire a live session here before it can mutate anything.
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

    const owner = eq(pushTokensTable.userId, userId);
    const deviceFilter = !allDevices && deviceId ? eq(pushTokensTable.deviceId, deviceId) : undefined;
    await tx.delete(pushTokensTable).where(and(owner, deviceFilter));

    const [remaining] = await tx
      .select({ token: pushTokensTable.token })
      .from(pushTokensTable)
      .where(owner)
      .orderBy(desc(pushTokensTable.updatedAt))
      .limit(1);
    await tx.update(usersTable)
      .set({ expoPushToken: remaining?.token ?? null, biometricEnabled: false, updatedAt: new Date() })
      .where(eq(usersTable.id, userId));

    return revoked.map((session) => session.id);
  });

  if (revokedIds.length) disconnectSessions(revokedIds, reason);
}

export async function revokeSession(sessionId: string, reason = "logout") {
  await db
    .update(authSessionsTable)
    .set({ revokedAt: new Date(), revokeReason: reason })
    .where(and(eq(authSessionsTable.id, sessionId), isNull(authSessionsTable.revokedAt)));
  disconnectSessions([sessionId], reason);
}

export async function revokeAllUserSessions(userId: string, reason: string) {
  await db
    .update(authSessionsTable)
    .set({ revokedAt: new Date(), revokeReason: reason })
    .where(and(eq(authSessionsTable.userId, userId), isNull(authSessionsTable.revokedAt)));
  disconnectUserSessions(userId, undefined, reason);
}
