import { validCoordinatePair } from "../../athoo-app/services/addressDetails.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { chooseDetailedAddress, hasUsableStreetDetail, isCoordinateAddress } from "../../athoo-app/services/addressDetails.ts";
import { pinPosition, pinMetrics } from "../../athoo-app/services/mapPinLayout.ts";

const coords = [33.7, 73.1] as const;
test("device house numbers and numbered streets win over a coarse server label", () => {
  const result = chooseDetailedAddress("Islamabad Capital Territory, Pakistan", {
    streetNumber: "12", street: "Street 3", name: "12", district: "Sector G-9",
    city: "Islamabad", subregion: "Islamabad", region: "Islamabad", postalCode: "44000", isoCountryCode: "pk"
  }, ...coords);
  assert.equal(result.label, "12 Street 3, Sector G-9, Islamabad, 44000");
  assert.equal(result.city, "Islamabad");
  assert.equal(result.area, "Sector G-9");
  assert.equal(result.countryCode, "PK");
  assert.equal(result.hasStreetDetail, true);
});
test("formatted address retains exact supplied landmark and detailed server wins over city-only device", () => {
  const result = chooseDetailedAddress("Islamabad", {
    city: "Islamabad", district: "F-7", formattedAddress: "House 22, Street 8, Near Test School, F-7, Islamabad", isoCountryCode: "PK"
  }, ...coords);
  assert.equal(result.label, "House 22, Street 8, Near Test School, F-7, Islamabad");
  const server = chooseDetailedAddress("Plot 7, Street 2, Test Sector, Islamabad", { city: "Islamabad", region: "Islamabad" }, ...coords);
  assert.equal(server.label, "Plot 7, Street 2, Test Sector, Islamabad");
  assert.equal(server.hasStreetDetail, true);
});
test("coordinate fallback and city-only addresses never invent building numbers", () => {
  const none = chooseDetailedAddress("33.70000, 73.10000", null, ...coords);
  assert.equal(none.label, "33.70000, 73.10000");
  assert.equal(isCoordinateAddress(none.label), true);
  assert.equal(none.hasStreetDetail, false);
  const city = chooseDetailedAddress("Islamabad, Pakistan", { city: "Islamabad", district: "Islamabad" }, ...coords);
  assert.equal(city.hasStreetDetail, false);
  assert.equal(hasUsableStreetDetail("Islamabad, Capital Territory, Pakistan"), false);
  assert.equal(hasUsableStreetDetail("Street 24, Sector G-11"), true);
});
test("selected pin sits above nearby provider and current GPS markers and its tip lands at the coordinate", () => {
  assert.ok(pinMetrics("selected").priority > pinMetrics("customer").priority);
  assert.ok(pinMetrics("customer").priority > pinMetrics("provider").priority);
  for (const kind of ["selected", "customer", "provider", "job"] as const) {
    const pin = pinPosition(180, 110, kind);
    assert.equal(pin.left + pin.width / 2, 180);
    assert.equal(pin.top + pin.height, 110);
  }
});

test("legacy null, blank, boolean and malformed coordinates cannot become map pins", () => {
  for (const invalid of [null, undefined, "", " ", false, true, NaN, Infinity, [], {}, "0x10", "invalid", 91]) {
    assert.equal(validCoordinatePair(invalid, 73.1), false);
  }
  assert.equal(validCoordinatePair(33.7, 181), false);
  assert.equal(validCoordinatePair(33.7, 73.1), true);
  assert.equal(validCoordinatePair("33.7", "73.1"), true);
  assert.equal(validCoordinatePair(0, 0), true);
});
