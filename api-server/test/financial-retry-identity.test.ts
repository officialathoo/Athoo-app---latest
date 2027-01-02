import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { sameFinancialRequest } from "../src/domain/financialRequestIdentity.ts";
import { verifyFinancialRetryReceipt } from "../../athoo-app/services/financialRetryReceipt.ts";

test("commission and withdrawal retries compare immutable request details, not review status", () => {
  const fields = ["amount", "accountTitle", "accountNumber", "note"] as const;
  const input = { amount: 500, accountTitle: "Test", accountNumber: "123", note: "" };
  const earlier = { ...input, note: null, status: "approved" };
  assert.equal(sameFinancialRequest(earlier, input, fields), true);
  assert.equal(sameFinancialRequest(earlier, { ...input, amount: 700 }, fields), false);
  assert.equal(sameFinancialRequest(earlier, { ...input, accountNumber: "456" }, fields), false);
  assert.doesNotThrow(() => verifyFinancialRetryReceipt(true, earlier, input, fields));
  assert.throws(() => verifyFinancialRetryReceipt(true, earlier, { ...input, amount: 700 }, fields), { code: "IDEMPOTENCY_CONFLICT" });
  assert.throws(() => verifyFinancialRetryReceipt(true, null, input, fields), { code: "IDEMPOTENCY_CONFLICT" });
  assert.doesNotThrow(() => verifyFinancialRetryReceipt(undefined, null, input, fields));
});

test("both server routes reject changed request IDs under the existing account transaction lock", () => {
  for (const route of ["withdrawals", "payments"]) {
    const source = readFileSync(new URL(`../src/routes/${route}.ts`, import.meta.url), "utf8");
    assert.match(source, /FOR UPDATE[\s\S]*if \(existing\) \{[\s\S]*sameFinancialRequest[\s\S]*IDEMPOTENCY_CONFLICT/);
  }
  const screen = readFileSync(new URL("../../athoo-app/app/(provider)/withdrawal-requests.tsx", import.meta.url), "utf8");
  assert.match(screen, /if \(submitInFlightRef.current\) return/);
  assert.match(screen, /submitInFlightRef.current = true;[\s\S]*await api.requestWithdrawal/);
  assert.match(screen, /finally \{\s*submitInFlightRef.current = false/);
});
