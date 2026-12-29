import assert from "node:assert/strict";
import test from "node:test";
import { toSelfUser } from "../src/lib/selfUser.ts";
import { COMMISSION_OVERDUE_REASON } from "../src/domain/commissionDeadline.ts";

test("self-profile is an explicit allowlist preserving user-visible state and hiding staff/auth internals", () => {
  const sample = {
    id: "fixture", role: "provider", name: "Fixture", phone: "03000000000", email: "fixture@example.invalid",
    verificationStatus: "approved", cnicExpiry: "2030-01-01", pendingCommission: 200, isBlocked: true,
    blockedReason: COMMISSION_OVERDUE_REASON, adminNotes: "staff-only", password: "fixture",
    expoPushToken: "fixture", adminFailedLoginCount: 1, adminTotpLastStep: 42, adminLockedUntil: new Date(),
    adminRole: "super_admin", adminPermissions: ["*"], futureSensitiveColumn: "fixture"
  };
  const result = toSelfUser(sample)!;
  assert.equal(result.name, sample.name);
  assert.equal(result.phone, sample.phone);
  assert.equal(result.email, sample.email);
  assert.equal(result.verificationStatus, sample.verificationStatus);
  assert.equal(result.cnicExpiry, sample.cnicExpiry);
  assert.equal(result.pendingCommission, 200);
  assert.equal(result.commissionRestricted, true);
  for (const key of ["adminNotes","password","expoPushToken","adminFailedLoginCount","adminTotpLastStep","adminLockedUntil","adminRole","adminPermissions","futureSensitiveColumn"]) {
    assert.equal(Object.hasOwn(result,key),false,key);
  }
  const admin = toSelfUser({...sample,role:"admin"})!;
  assert.equal(admin.adminRole,"super_admin");
  assert.deepEqual(admin.adminPermissions,["*"]);
  assert.equal(Object.hasOwn(admin,"adminNotes"),false);
  assert.equal(toSelfUser(null),null);
});
