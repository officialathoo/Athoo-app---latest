import assert from "node:assert/strict";
import { test } from "node:test";
import { boundedWholeAmount, MAX_HOURLY_OFFER_PKR, MAX_TRAVEL_CHARGE_PKR } from "../src/domain/bookingAmounts.ts";

test("booking prices use whole PKR amounts within the existing negotiated limits", () => {
  const rate = { min: 0, max: MAX_HOURLY_OFFER_PKR };
  const travel = { min: 0, max: MAX_TRAVEL_CHARGE_PKR };
  assert.equal(boundedWholeAmount(MAX_HOURLY_OFFER_PKR, rate), MAX_HOURLY_OFFER_PKR);
  assert.equal(boundedWholeAmount(MAX_TRAVEL_CHARGE_PKR, travel), MAX_TRAVEL_CHARGE_PKR);
  assert.equal(boundedWholeAmount(" 500 ", travel), 500);
  assert.equal(boundedWholeAmount(0, travel), 0);
  for (const outside of [MAX_HOURLY_OFFER_PKR + 1, -1, 12.5, "12.5", "1e6", true, null, "", Infinity]) {
    assert.equal(boundedWholeAmount(outside, rate), null);
  }
  assert.equal(boundedWholeAmount(MAX_TRAVEL_CHARGE_PKR + 1, travel), null);
});
