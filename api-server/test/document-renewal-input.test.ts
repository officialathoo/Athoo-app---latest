import test from "node:test";
import assert from "node:assert/strict";
import { renewalFields, renewalQuery, renewalReview } from "../src/domain/documentRenewalInput.ts";

test("renewal fields remain compatible with current mobile payloads and reject coerced types", () => {
  const input = { documentType: "cnic_front", url: "/objects/uploads/private/fixture/a.png", expiryNotApplicable: true, label: "CNIC" };
  assert.equal(renewalFields(input)?.expiryNotApplicable, true);
  assert.equal(renewalFields({ ...input, expiryNotApplicable: "false" })?.expiryNotApplicable, "false");
  assert.equal(renewalFields({ ...input, label: undefined })?.label, null);
  for (const bad of [null, [], { ...input, url: {} }, { ...input, issuedAt: [] }, { ...input, label: "x".repeat(121) }, { ...input, expiryNotApplicable: ["true"] }, { ...input, documentType: ["cnic_front"] }]) assert.equal(renewalFields(bad), null);
});

test("renewal pagination bounds types and offset but preserves limit clamping and defaults", () => {
  assert.deepEqual(renewalQuery({}), { status: "pending", page: 1, limit: 25, offset: 0, providerId: "" });
  assert.deepEqual(renewalQuery({ status: "all", page: "2", limit: "999", provider: "private-id" }), { status: "all", page: 2, limit: 100, offset: 100, providerId: "private-id" });
  for (const bad of [{ page: "1.5" }, { page: "99999999" }, { limit: "NaN" }, { limit: "0" }, { status: ["pending", "all"] }, { provider: ["alpha"] }]) assert.equal(renewalQuery(bad), null);
});

test("review accepts only known decisions and bounded rejection text", () => {
  assert.deepEqual(renewalReview({ status: "approved" }), { decision: "approved", note: "" });
  assert.deepEqual(renewalReview({ status: "rejected", rejectionNote: "  Please replace certificate. " }), { decision: "rejected", note: "Please replace certificate." });
  for (const bad of [{ status: ["approved"] }, { status: "cancelled" }, { status: "rejected", rejectionNote: "x" }, { status: "rejected", rejectionNote: {} }, { status: "rejected", rejectionNote: "x".repeat(4001) }]) assert.equal(renewalReview(bad), null);
});
