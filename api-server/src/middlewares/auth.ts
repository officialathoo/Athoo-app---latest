import { Request, Response, NextFunction } from "express";
import type { SignOptions } from "jsonwebtoken";
import { createJwtCodec } from "../lib/jwtCodec";
import { isCommissionRestricted } from "../domain/commissionDeadline";
import { db } from "@workspace/db";
import { usersTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { hasAdminPermission } from "../lib/adminPermissions";
import { recordUserActivity } from "../lib/inactivityLifecycle";

const jwtSecret = process.env["JWT_SECRET"];
if (!jwtSecret) throw new Error("FATAL: JWT_SECRET environment variable is required.");
const JWT_SECRET: string = jwtSecret;
const JWT_ISSUER = process.env["JWT_ISSUER"] || "athoo-api";
const JWT_AUDIENCE = process.env["JWT_AUDIENCE"] || "athoo-clients";
const acceptLegacyRaw = process.env.JWT_ACCESS_ACCEPT_HS256?.trim() || "true";
if (!["true", "false"].includes(acceptLegacyRaw)) throw new Error("JWT_ACCESS_ACCEPT_HS256 must be true or false.");
const tokenCodec = createJwtCodec({
  secret: JWT_SECRET,
  issuer: JWT_ISSUER,
  audience: JWT_AUDIENCE,
  accessAlgorithm: process.env.JWT_ACCESS_SIGNING_ALG,
  acceptLegacyAccess: acceptLegacyRaw === "true",
  signingKid: process.env.JWT_ACCESS_SIGNING_KID,
  signingPrivateKey: process.env.JWT_ACCESS_PRIVATE_KEY_B64 ? Buffer.from(process.env.JWT_ACCESS_PRIVATE_KEY_B64, "base64").toString("utf8") : undefined,
  verificationJwks: process.env.JWT_ACCESS_VERIFY_JWKS,
});

export function getAccessTokenJwks() { return tokenCodec.jwks(); }


export interface JwtPayload {
  userId: string;
  role: string;
  sessionId?: string;
  tokenType?: "access" | "purpose";
  purpose?: string;
  otpId?: string;
  adminRole?: string;
  adminPermissions?: string[];
  deviceId?: string;
  commissionRestricted?: boolean;
}
export interface AuthRequest extends Omit<Request, "params"> {
  user?: JwtPayload & { phone?: string };
  params: { [key: string]: string };
}

export function signToken(payload: JwtPayload, expiresIn = "15m"): string {
  return tokenCodec.sign(payload, expiresIn as SignOptions["expiresIn"]);
}

export function signAccessToken(user: any, sessionId: string): string {
  return signToken({
    userId: user.id, role: user.role, sessionId, tokenType: "access",
    adminRole: user.adminRole ?? undefined,
    adminPermissions: Array.isArray(user.adminPermissions) ? user.adminPermissions : [],
  }, "15m");
}

export function signPurposeToken(payload: Omit<JwtPayload, "tokenType">, expiresIn = "2m") {
  return signToken({ ...payload, tokenType: "purpose" }, expiresIn);
}

export function verifyToken(token: string): JwtPayload | null {
  return tokenCodec.verify(token) as JwtPayload | null;
}

export async function verifyActivePurposeToken(token: string, purpose: string): Promise<JwtPayload | null> {
  const decoded = verifyToken(token);
  if (!decoded || decoded.tokenType !== "purpose" || decoded.purpose !== purpose || !decoded.sessionId) return null;
  const { isSessionActive } = await import("../lib/session");
  if (!(await isSessionActive(decoded.sessionId, decoded.userId, decoded.deviceId, decoded.role))) return null;
  const user = await loadUserFromToken(decoded);
  if (accountError(user)) return null;
  return { userId: user!.id, role: user!.role, sessionId: decoded.sessionId, tokenType: "purpose", purpose, adminRole: user!.adminRole ?? undefined, adminPermissions: Array.isArray(user!.adminPermissions) ? user!.adminPermissions as string[] : [] };
}

export async function verifyActiveAccessToken(token: string, deviceId?: unknown, opts?: { allowCommissionRecovery?: boolean }): Promise<JwtPayload | null> {
  const decoded = verifyToken(token);
  if (!decoded || decoded.tokenType !== "access" || !decoded.sessionId) return null;
  const { isSessionActive } = await import("../lib/session");
  if (!(await isSessionActive(decoded.sessionId, decoded.userId, deviceId, decoded.role))) return null;
  const user = await loadUserFromToken(decoded);
  if (accountError(user, opts)) return null;
  return {
    commissionRestricted: isCommissionRestricted(user),
    userId: user!.id,
    role: user!.role,
    sessionId: decoded.sessionId,
    tokenType: "access",
    adminRole: user!.adminRole ?? undefined,
    adminPermissions: Array.isArray(user!.adminPermissions) ? user!.adminPermissions as string[] : [],
  };
}

async function loadUserFromToken(decoded: JwtPayload) {
  return db.query.usersTable.findFirst({
    where: eq(usersTable.id, decoded.userId),
    columns: {
      id: true, role: true, adminRole: true, adminPermissions: true, accountStatus: true,
      isBlocked: true, blockedReason: true, isDeactivated: true, inactivityState: true,
      pendingCommission: true,
    },
  });
}
function accountError(user: Awaited<ReturnType<typeof loadUserFromToken>>, opts?: { allowDeactivated?: boolean; allowCommissionRecovery?: boolean }) {
  if (!user) return { status: 401, error: "Account not found" };
  if (user.isDeactivated && !opts?.allowDeactivated) return { status: 403, error: "This account has been deactivated. Please contact support." };
  if (user.isBlocked && !(opts?.allowCommissionRecovery && user.accountStatus === "active" && isCommissionRestricted(user))) {
    const commissionRestricted = isCommissionRestricted(user);
    return { status: 403, error: commissionRestricted ? "Commission payment is required." : user.blockedReason || "This account has been blocked. Please contact support.", code: commissionRestricted ? "COMMISSION_PAYMENT_REQUIRED" : "ACCOUNT_BLOCKED" };
  }
  if (user.accountStatus === "deleted") return { status: 403, error: "This account is no longer available." };
  return null;
}
function buildAuthMiddleware(opts: { allowDeactivated?: boolean; allowCommissionRecovery?: boolean } = {}) {
  return async function (req: AuthRequest, res: Response, next: NextFunction) {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) return void res.status(401).json({ error: "Unauthorized" });
    try {
      const decoded = verifyToken(authHeader.slice(7));
      if (!decoded) return void res.status(401).json({ error: "Invalid or expired token" });
      if (decoded.tokenType !== "access" || !decoded.sessionId) return void res.status(401).json({ error: "Invalid token type" });
      const user = await loadUserFromToken(decoded);
      const { isSessionActive } = await import("../lib/session");
      if (!(await isSessionActive(decoded.sessionId, decoded.userId, req.headers["x-athoo-device-id"], user?.role))) {
        return void res.status(401).json({ error: "Session expired or replaced by a newer login", code: "SESSION_REVOKED" });
      }
      const error = accountError(user, opts);
      if (error) return void res.status(error.status).json({ error: error.error, code: error.code });
      req.user = { userId: user!.id, role: user!.role, sessionId: decoded.sessionId, tokenType: "access", adminRole: user!.adminRole ?? undefined, adminPermissions: Array.isArray(user!.adminPermissions) ? user!.adminPermissions as string[] : [] };
      void recordUserActivity(user!).catch(() => undefined);
      next();
    } catch { return void res.status(401).json({ error: "Invalid or expired token" }); }
  };
}
export const requireAuth = buildAuthMiddleware();
export const requireAuthAllowCommissionRecovery = buildAuthMiddleware({ allowCommissionRecovery: true });
export const requireAuthAllowDeactivated = buildAuthMiddleware({ allowDeactivated: true });
export function requireAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) return void res.status(401).json({ error: "Unauthorized" });
  if (req.user.role !== "admin") return void res.status(403).json({ error: "Admin only" });
  next();
}
export function requireSuperAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) return void res.status(401).json({ error: "Unauthorized" });
  if (req.user.role !== "admin") return void res.status(403).json({ error: "Admin only" });
  if (req.user.adminRole !== "super_admin") return void res.status(403).json({ error: "Super admin access required" });
  next();
}
export function requirePermission(permission: string) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return void res.status(401).json({ error: "Unauthorized" });
    if (req.user.role !== "admin") return void res.status(403).json({ error: "Admin only" });
    if (!hasAdminPermission(req.user, permission)) {
      return void res.status(403).json({ error: `Permission required: ${permission}` });
    }
    next();
  };
}
