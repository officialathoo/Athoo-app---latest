import type { AdminUser, SidebarCounts } from "./types";
import { hasAdminUiPermission } from "./permissions.ts";

export const ADMIN_NOTIFICATIONS_KEY = ["admin-notifications"] as const;
export const SIDEBAR_COUNTS_KEY = ["sidebar-counts"] as const;
export const ADMIN_MUTATION_EVENT = "athoo:admin-mutation";
export const ADMIN_LIVE_POLL_MS = 20_000;

export const COUNT_PERMISSIONS = {
  pendingVerifications: "verification.read", pendingDocumentRenewals: "verification.read",
  pendingCommissionPayments: "finance.read", pendingWithdrawals: "finance.read",
  pendingRefunds: "finance.read", openSupportTickets: "complaints.read",
  pendingRateRequests: "verification.read", pendingSubscriptions: "finance.read",
  pendingServiceRequests: "operations.read", pendingDeletionRequests: "operations.read",
  inactiveAccountsForReview: "users.read", openReportedIssues: "support.read",
  overdueNegotiations: "operations.read", unreadNotifications: "notifications.read",
} satisfies Record<keyof SidebarCounts, string>;

export function visibleSidebarCounts(counts: SidebarCounts | undefined, admin: AdminUser | null): SidebarCounts {
  return Object.fromEntries(Object.entries(COUNT_PERMISSIONS).map(([key, permission]) => {
    const value = counts?.[key as keyof SidebarCounts];
    return [key, hasAdminUiPermission(admin, permission) && Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0];
  })) as unknown as SidebarCounts;
}

type Notice = { id: string; isRead: boolean; createdAt: string };
// A first successful snapshot is the baseline; no chime for historical unread
// items. Use server timestamps plus IDs, not count changes (another tab can read).
export function createNoticeArrivalTracker() {
  let initialized = false;
  let latest = -Infinity;
  let lastIds = new Set<string>();
  return (items: readonly Notice[]) => {
    const arrivals = initialized ? items.filter(item => !item.isRead && !lastIds.has(item.id)
      && Number.isFinite(Date.parse(item.createdAt)) && Date.parse(item.createdAt) >= latest) : [];
    for (const item of items) {
      const created = Date.parse(item.createdAt);
      if (Number.isFinite(created)) latest = Math.max(latest, created);
    }
    lastIds = new Set(items.map(item => item.id));
    initialized = true;
    return arrivals;
  };
}
