import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSavedAddressBody } from "../src/lib/savedAddressValidation.ts";

const payload = { label: " Home ", address: "House 1, Street 2, Test Area", latitude: 33.7, longitude: 73.1, locationCity: "Test City", locationArea: "Test Area", locationSource: "pin", locationCountryCode: "PK", locationConfirmedAt: "2026-12-28T00:00:00Z" };

test("saved address payload accepts current clients and canonical location aliases", () => {
  assert.equal(parseSavedAddressBody(payload)?.label, "Home");
  assert.equal(parseSavedAddressBody(payload)?.icon, "map-pin");
  assert.equal(parseSavedAddressBody({ ...payload, icon: "home", city: "Test City" })?.icon, "home");
});

test("malformed and over-posted address inputs are rejected before DB calls", () => {
  for (const value of [null, [], {}, { ...payload, label: 123 }, { ...payload, address: {} },
    { ...payload, label: "x".repeat(101) }, { ...payload, address: "x".repeat(301) },
    { ...payload, icon: {} }, { ...payload, icon: "<script>" },
    { ...payload, userId: "victim" }, { ...payload, isDefault: true }, { ...payload, role: "admin" }]) {
    assert.equal(parseSavedAddressBody(value), null);
  }
});
