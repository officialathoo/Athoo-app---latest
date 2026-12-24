import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMMISSION_LIMIT_REASON,
  COMMISSION_OVERDUE_REASON,
  COMMISSION_PROOF_NAME,
  commissionBlockCleared,
  commissionThresholdMask,
  currentCommissionLimit,
  providerCommissionLimit,
  isCommissionRestricted,
} from "../src/domain/commissionDeadline.ts";
import { accountUnavailableResponse } from "../src/lib/authOtpPolicy.ts";

const activeProvider = { role: "provider", accountStatus: "active", isBlocked: true, pendingCommission: 500 };

test("commission blocks allow login for recovery without changing other account blocks", () => {
  const overdue = { ...activeProvider, blockedReason: COMMISSION_OVERDUE_REASON };
  assert.equal(isCommissionRestricted(overdue), true);
  assert.equal(accountUnavailableResponse(overdue, "provider"), null);
  assert.equal(accountUnavailableResponse({ ...overdue, isDeactivated: true }, "provider")?.code, "ACCOUNT_DEACTIVATED");
  assert.equal(accountUnavailableResponse({ ...overdue, blockedReason: "Suspended by support" }, "provider")?.code, "ACCOUNT_BLOCKED");
  assert.equal(isCommissionRestricted({ ...overdue, role: "customer" }), false);
});

test("overdue balances require full settlement and preserve manual restrictions", () => {
  const overdue = { ...activeProvider, blockedReason: COMMISSION_OVERDUE_REASON };
  assert.equal(commissionBlockCleared(overdue, 1), false);
  assert.equal(commissionBlockCleared(overdue, 0), true);
  assert.equal(commissionBlockCleared({ ...overdue, blockedReason: COMMISSION_LIMIT_REASON }, 400), false);
  assert.equal(commissionBlockCleared({ ...overdue, blockedReason: "Suspended by support" }, 0), false);
});

test("restricted uploads recognize only the commission receipt filename", () => {
  assert.equal(COMMISSION_PROOF_NAME.test("commission-payment-receipt.png"), true);
  assert.equal(COMMISSION_PROOF_NAME.test("commission-payment-receipt.png.pdf"), false);
  assert.equal(COMMISSION_PROOF_NAME.test("profile.png"), false);
});

test("scheduled commission limits activate at the chosen instant and preserve provider overrides", () => {
  const policy = {
    defaultCommissionLimit: 5000,
    commissionLimitSchedule: [
      { effectiveAt: "2027-01-01T12:00:00.000Z", limit: 3000 },
      { effectiveAt: "2027-01-02T12:00:00.000Z", limit: 6000 },
    ],
  };
  const first = Date.parse(policy.commissionLimitSchedule[0].effectiveAt);
  assert.equal(currentCommissionLimit(policy, first - 1), 5000);
  assert.equal(currentCommissionLimit(policy, first), 3000);
  assert.equal(providerCommissionLimit({}, policy, first), 3000);
  assert.equal(providerCommissionLimit({ commissionLimit: 4000 }, policy, first), 4000);
  assert.equal(currentCommissionLimit({ ...policy, defaultCommissionLimit: 7000, commissionLimitUpdatedAt: "2027-01-01T13:00:00Z" }, first + 3_600_000), 7000);
});

test("commission milestones include threshold equality without marking later milestones", () => {
  for (const [balance, mask] of [[2499, 0], [2500, 1], [3750, 3], [4500, 7], [5000, 15]]) {
    assert.equal(commissionThresholdMask(balance, 5000), mask);
  }
});
