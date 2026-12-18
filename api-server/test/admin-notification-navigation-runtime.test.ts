import test from "node:test";
import assert from "node:assert/strict";
import { resolveAdminNotificationLink } from "../../admin-panel/src/lib/adminNotificationRouting.ts";

test("notification routing preserves legitimate navigation and encodes identifiers", () => {
  assert.equal(resolveAdminNotificationLink({ link: "/admin/bookings/abc" }), "/bookings?focus=abc");
  assert.equal(resolveAdminNotificationLink({ link: "/admin/refunds/a%26b" }), "/refunds?focus=a%26b");
  assert.equal(resolveAdminNotificationLink({ link: "/users?focus=abc" }), "/users?focus=abc");
  assert.equal(resolveAdminNotificationLink({ type: "refund_requested" }), "/refunds");
});

test("notification routing rejects external and malformed navigation paths", () => {
  for (const link of ["https://example.invalid", "//example.invalid", "/admin/bookings/..", "/admin/bookings/%2e%2e", "/admin/bookings/%5c", "/admin/bookings/%00", "/admin/bookings/%ZZ", "/%2fexample.invalid", "/admin/finance/../../users"]) {
    assert.equal(resolveAdminNotificationLink({ link }), null, link);
  }
  assert.equal(resolveAdminNotificationLink({ link: "/admin/bookings/%ZZ", type: "booking" }), "/bookings");
});
