import assert from "node:assert/strict";
import test from "node:test";
import { ADMIN_PERMISSIONS, ADMIN_ROLES, hasAdminPermission } from "../src/lib/adminPermissions.ts";
import { hasAdminUiPermission } from "../../admin-panel/src/lib/permissions.ts";
import { createNoticeArrivalTracker, visibleSidebarCounts, COUNT_PERMISSIONS } from "../../admin-panel/src/lib/adminLiveState.ts";
import { parseAdminReportRange } from "../src/domain/adminReportRange.ts";
import { splitReportRange, aggregateRows, validateReportRange } from "../../admin-panel/src/lib/reportRange.ts";

test("admin UI and backend have identical grants for every role and custom grant", () => {
  for (const adminRole of ADMIN_ROLES) for (const grants of [[], ["finance.read"], ["verification.read"], ["support.write"]]) {
    const admin = { id: "fixture", name: "Fixture", phone: "", role: "admin", adminRole, adminPermissions: grants };
    for (const perm of ADMIN_PERMISSIONS) assert.equal(hasAdminUiPermission(admin, perm), hasAdminPermission(admin, perm), `${adminRole}: ${perm}`);
  }
  const custom = { id: "custom", name: "Fixture", phone: "", role: "admin", adminRole: "custom", adminPermissions: ["finance.read"] };
  assert.equal(hasAdminUiPermission(custom, "finance.read"), true);
  assert.equal(hasAdminUiPermission(custom, "finance.write"), false);
  assert.equal(hasAdminUiPermission(custom, "dashboard.read"), false);
});

test("sidebar counts only show permitted resources; master sees every count", () => {
  const all = Object.fromEntries(Object.keys(COUNT_PERMISSIONS).map(key => [key, 12])) as any;
  const master = { id: "master", name: "Master", phone: "", role: "admin", adminRole: "super_admin" };
  assert.deepEqual(visibleSidebarCounts(all, master), all);
  const support = { ...master, adminRole: "support" };
  const count = visibleSidebarCounts(all, support);
  assert.equal(count.pendingRefunds, 0);
  assert.equal(count.pendingVerifications, 0);
  assert.equal(count.openSupportTickets, 12);
  assert.equal(visibleSidebarCounts({ ...all, openSupportTickets: -2 }, support).openSupportTickets, 0);
});

test("notification sound triggers for actual new unread IDs not baseline or read-count changes", () => {
  const seen = createNoticeArrivalTracker();
  const a = { id: "a", isRead: false, createdAt: "2026-12-28T00:00:00Z" };
  const b = { id: "b", isRead: false, createdAt: "2026-12-28T00:00:01Z" };
  assert.deepEqual(seen([a]), []);
  assert.deepEqual(seen([b, a]), [b]);
  assert.deepEqual(seen([b, { ...a, isRead: true }]), []);
  assert.deepEqual(seen([b, a]), []);
  const old = { ...a, id: "older", createdAt: "2026-12-27T23:00:00Z" };
  assert.deepEqual(seen([b, a, old]), []);
});

test("multi-year report bounds, leap dates, contiguous partitions, and exact aggregation", () => {
  assert.equal(parseAdminReportRange("2024-02-30", "2025-01-01"), null);
  assert.equal(validateReportRange("2024-02-30", "2025-01-01") !== null, true);
  assert.equal(parseAdminReportRange("2010-01-01", "2026-01-01"), null);
  const dates = splitReportRange("2023-01-01", "2025-12-31");
  assert.equal(dates.length, 4);
  assert.equal(dates[0].from, "2023-01-01");
  assert.equal(dates.at(-1)?.to, "2025-12-31");
  for (let i = 1; i < dates.length; i++) assert.equal(Date.parse(dates[i].from) - Date.parse(dates[i-1].to), 86400000);
  assert.equal(parseAdminReportRange("2023-01-01", "2025-12-31")?.granularity, "month");
  assert.deepEqual(aggregateRows([{ day:"2024-02-28", amount: 9 }, { day:"2024-02-29", amount: 21 }], "day", ["amount"], value => value.slice(0,7)), [{ day:"2024-02", amount: 30 }]);
});
