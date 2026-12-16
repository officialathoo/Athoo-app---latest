import assert from "node:assert/strict";
import test from "node:test";
import { calculateBillingDiscount, chooseCommissionIncentive, type IncentiveRule } from "../src/domain/billingPromotions.ts";
import { bookingMonthBounds } from "../src/domain/booking-schedule.ts";

test("customer promotions enforce a minimum bill and cap both percentage and fixed discounts", () => {
  const percentage = { discountType: "percentage", discountValue: 10, minBookingValue: 500, maxDiscountAmount: 80 };
  assert.equal(calculateBillingDiscount(percentage, 499), 0);
  assert.equal(calculateBillingDiscount(percentage, 500), 50);
  assert.equal(calculateBillingDiscount(percentage, 1500), 80);
  const fixed = { ...percentage, discountType: "fixed", discountValue: 100, maxDiscountAmount: null };
  assert.equal(calculateBillingDiscount(fixed, 500), 100);
  assert.equal(calculateBillingDiscount({ ...fixed, maxDiscountAmount: 70 }, 500), 70);
  assert.equal(calculateBillingDiscount({ ...fixed, minBookingValue: 0 }, 60), 60);
});

test("provider incentives count earlier completed jobs and qualifying totals and pick one discount", () => {
  const rule: IncentiveRule = {
    id: "rule", name: "Monthly incentive", isActive: true, audience: "selected", providerIds: ["eligible"],
    discountPercent: 10, completedJobsRequired: 10, minimumJobValue: 500, monthlyJobValueRequired: 2000,
  };
  const job = { providerId: "eligible", previousJobs: 10, previousJobValue: 2000, jobValue: 500, commission: 50 };
  assert.equal(chooseCommissionIncentive([rule], job)?.discount, 5);
  assert.equal(chooseCommissionIncentive([rule], { ...job, previousJobs: 9 }), null);
  assert.equal(chooseCommissionIncentive([rule], { ...job, jobValue: 499 }), null);
  assert.equal(chooseCommissionIncentive([rule], { ...job, previousJobValue: 1999 }), null);
  assert.equal(chooseCommissionIncentive([rule], { ...job, providerId: "other" }), null);
  assert.equal(chooseCommissionIncentive([{ ...rule, isActive: false }], job), null);
  assert.equal(chooseCommissionIncentive([rule, { ...rule, id: "higher", discountPercent: 20 }], job)?.discount, 10);
});

test("billing month rolls over at midnight in the configured booking time zone", () => {
  assert.equal(bookingMonthBounds(new Date("2027-01-31T18:59:59Z")).start.toISOString(), "2026-12-31T19:00:00.000Z");
  assert.equal(bookingMonthBounds(new Date("2027-01-31T19:00:00Z")).start.toISOString(), "2027-01-31T19:00:00.000Z");
});
