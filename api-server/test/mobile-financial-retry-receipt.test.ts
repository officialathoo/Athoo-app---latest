import assert from "node:assert/strict";
import test from "node:test";
import { verifyFinancialRetryReceipt } from "../../athoo-app/services/financialRetryReceipt.ts";

test("legacy live API duplicate receipt is accepted only if its immutable financial details match", () => {
  const fields = ["amount", "accountTitle", "accountNumber", "note"] as const;
  const input = { amount: 500, accountTitle: "Test", accountNumber: "123", note: "" };
  const earlier = { ...input, note: null, status: "approved" };
  assert.doesNotThrow(() => verifyFinancialRetryReceipt(true, earlier, input, fields));
  for (const changed of [{ ...input, amount: 700 }, { ...input, accountNumber: "456" }, null]) {
    assert.throws(() => verifyFinancialRetryReceipt(true, changed, input, fields), { code: "IDEMPOTENCY_CONFLICT" });
  }
  assert.doesNotThrow(() => verifyFinancialRetryReceipt(undefined, null, input, fields));
});
