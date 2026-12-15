import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMMISSION_LIMIT_REASON,
  COMMISSION_OVERDUE_REASON,
  COMMISSION_PROOF_NAME,
  commissionBlockCleared,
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
  assert.equal(commissionBlockCleared(overdue, 1, 5000), false);
  assert.equal(commissionBlockCleared(overdue, 0, 5000), true);
  assert.equal(commissionBlockCleared({ ...overdue, blockedReason: COMMISSION_LIMIT_REASON }, 400, 500), true);
  assert.equal(commissionBlockCleared({ ...overdue, blockedReason: "Suspended by support" }, 0, 5000), false);
});

test("restricted uploads recognize only the commission receipt filename", () => {
  assert.equal(COMMISSION_PROOF_NAME.test("commission-payment-receipt.png"), true);
  assert.equal(COMMISSION_PROOF_NAME.test("commission-payment-receipt.png.pdf"), false);
  assert.equal(COMMISSION_PROOF_NAME.test("profile.png"), false);
});
