import crypto from "node:crypto";
import { db } from "@workspace/db";
import { adminNotificationsTable } from "@workspace/db/schema";
import { emitToRole, emitToUser } from "./eventBus";
import { and, eq, isNull, notInArray, or, sql } from "drizzle-orm";
import { hasAdminPermission } from "./adminPermissions";

export type CreateAdminNotificationInput = {
  title: string;
  message: string;
  type?: string;
  link?: string | null;
  targetAdminId?: string | null;
};

export function normalizeAdminNotificationLink(value: unknown): string | null {
  const raw = String(value || "").trim();
  if (!raw) return null;
  if (raw.length > 500 || /[\r\n]/.test(raw) || /^(?:https?:)?\/\//i.test(raw)) return null;
  let normalized = raw.startsWith("/") ? raw : `/${raw}`;
  if (/^\/(reported-issues|users)(?:\/|\?|$)/.test(normalized)) normalized = `/admin${normalized}`;
  if (!normalized.startsWith("/admin/") && normalized !== "/admin") return null;
  try {
    const parsed = new URL(normalized, "https://admin.invalid");
    const decodedPath = decodeURIComponent(parsed.pathname);
    if (parsed.origin !== "https://admin.invalid" || /[\\\\\x00-\x1f\x7f]/.test(decodedPath) || decodedPath.split("/").some((part) => part === "." || part === "..")) return null;
    if (parsed.pathname !== "/admin" && !parsed.pathname.startsWith("/admin/")) return null;
  } catch { return null; }
  return normalized;
}

type NotificationExecutor = Pick<typeof db, "insert">;
type AdminIdentity = Parameters<typeof hasAdminPermission>[0] & { userId: string };
const RESOURCE_TYPES: Record<string, string> = {
  booking: "bookings.read", broadcast: "broadcasts.read", verification: "verification.read",
  commission_payment: "finance.read", withdrawal: "finance.read", refund: "finance.read",
  premium: "finance.read", subscription: "finance.read", rate_request: "verification.read",
  support: "support.read", support_ticket: "support.read", reported_issue: "support.read",
  lead: "users.read", account: "users.read", users: "users.read", deletion: "operations.read",
  service_request: "operations.read", security: "audit.read",
};

export function adminNotificationVisibility(admin: AdminIdentity) {
  if (!hasAdminPermission(admin, "notifications.read")) return sql`FALSE`;
  const prohibited = Object.entries(RESOURCE_TYPES).filter(([, permission]) => !hasAdminPermission(admin, permission)).map(([type]) => type);
  return and(or(eq(adminNotificationsTable.targetAdminId, admin.userId), isNull(adminNotificationsTable.targetAdminId)),
    prohibited.length ? notInArray(adminNotificationsTable.type, prohibited) : undefined)!;
}

export async function persistAdminNotification(executor: NotificationExecutor, input: CreateAdminNotificationInput, eventKey?: string) {
  const notification = {
    id: eventKey ? `event:${crypto.createHash("sha256").update(eventKey).digest("hex")}` : crypto.randomUUID(),
    title: input.title.trim().slice(0, 180),
    message: input.message.trim().slice(0, 1200),
    type: String(input.type || "info").trim().slice(0, 60) || "info",
    link: normalizeAdminNotificationLink(input.link),
    targetAdminId: input.targetAdminId || null,
    readByAdminIds: [] as string[],
  };

  if (!notification.title || !notification.message) {
    throw new Error("Admin notification title and message are required");
  }

  const [inserted] = await executor.insert(adminNotificationsTable).values(notification).onConflictDoNothing({ target: adminNotificationsTable.id }).returning();
  return inserted;
}
export function publishAdminNotification(notification: typeof adminNotificationsTable.$inferSelect | undefined) {
  if (!notification) return;
  // Send a refresh hint only, not sensitive payload to every admin socket.
  const payload = { notificationId: notification.id };

  if (notification.targetAdminId) emitToUser(notification.targetAdminId, "notification:new", payload);
  else emitToRole("admin", "notification:new", payload);
}
export async function createAdminNotification(input: CreateAdminNotificationInput, eventKey?: string) {
  const notification = await persistAdminNotification(db, input, eventKey);
  publishAdminNotification(notification);
  return notification;
}
