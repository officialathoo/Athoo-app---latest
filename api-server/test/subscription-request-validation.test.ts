import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSubscriptionRequest, SubscriptionRequestError } from "../src/domain/subscriptionRequest.ts";

const input = { planId: "plan-1", billingPeriod: "monthly", clientRequestId: "request-1", paymentReference: " REF-12 ", screenshotUrl: "uploads/private/customer/receipt.png" };

test("canonical subscription requests preserve identity and normalize owned receipt paths", () => {
  assert.deepEqual(parseSubscriptionRequest(input), { ...input, paymentReference: "REF-12", screenshotUrl: "/objects/uploads/private/customer/receipt.png" });
  assert.equal(parseSubscriptionRequest({ planId: "free", clientRequestId: "request" }).billingPeriod, "monthly");
});
test("malformed, oversized and over-posted subscription data fails before database work", () => {
  for (const body of [null, {}, [], { ...input, planId: {} }, { ...input, billingPeriod: "weekly" },
    { ...input, clientRequestId: true }, { ...input, screenshotUrl: {} }, { ...input, screenshotUrl: ["receipt"] },
    { ...input, screenshotUrl: "https://example.com/receipt.png" }, { ...input, paymentReference: [] },
    { ...input, paymentReference: "a".repeat(121) }, { ...input, amount: 0 },
    { ...input, status: "active" }, { ...input, userId: "another-user" }]) {
    assert.throws(() => parseSubscriptionRequest(body), SubscriptionRequestError);
  }
});
