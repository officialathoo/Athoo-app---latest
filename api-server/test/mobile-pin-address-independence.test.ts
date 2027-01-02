import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { coordinateLabel, parseCoordinateSearch } from "../../athoo-app/services/coordinateSearch.ts";
import { chooseDetailedAddress } from "../../athoo-app/services/addressDetails.ts";

const read = (path: string) => fs.readFileSync(new URL("../../" + path, import.meta.url), "utf8");
test("GPS coordinates remain exact even when address details are only an area or absent", () => {
  const latitude = 33.701234567, longitude = 73.091234567;
  const label = coordinateLabel(latitude, longitude);
  assert.deepEqual(parseCoordinateSearch(label), {kind:"coordinate", latitude, longitude});
  const area = chooseDetailedAddress("Fixture Town, Fixture City", null, latitude, longitude, {city:"Fixture City", area:"Fixture Town", countryCode:"PK", precision:"area"});
  assert.equal(area.hasStreetDetail, false);
  const noAddress = chooseDetailedAddress(null, null, latitude, longitude);
  assert.equal(noAddress.hasStreetDetail, false);
  assert.deepEqual(parseCoordinateSearch(label), {kind:"coordinate", latitude, longitude});
});
test("both map pickers show coordinates and allow confirmation without waiting for reverse geocoding", () => {
  const search = read("athoo-app/app/(customer)/(tabs)/search.tsx");
  const map = read("athoo-app/app/(customer)/map.tsx");
  const booking = read("athoo-app/app/(customer)/book-service.tsx");
  const picker = read("athoo-app/components/maps/LocationSearchPicker.tsx");
  assert.match(search, /testID="search-selected-pin-coordinates"/);
  assert.match(search, /Location pin ready/);
  assert.doesNotMatch(search, /setLocationError\(tr\("GPS pin found/);
  assert.match(search, /const usePickedAddressOnly = \(\) => \{\s*if \(!pickedLocation \|\| !isValidMapCoord/);
  assert.doesNotMatch(search, /disabled=\{resolvingAddress\}/);
  assert.match(map, /testID="map-selected-pin-coordinates"/);
  assert.doesNotMatch(map, /disabled=\{!pickedLocation \|\| resolving\}/);
  assert.match(picker, /\.catch\(\(\) => fallback\)/);
  assert.match(booking, /validCoordinatePair\(paramPickedLat, paramPickedLng\)/);
  assert.match(booking, /\[address\.trim\(\), manualDetails\.trim\(\)\]/);
  assert.match(booking, /pickedLat: userLocation\.latitude/);
  assert.match(booking, /pickedLng: userLocation\.longitude/);
});
