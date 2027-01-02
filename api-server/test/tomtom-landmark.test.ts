import assert from "node:assert/strict";
import test from "node:test";
import { toResult, closestLandmark } from "../src/maps/providers/tomtom.ts";

test("TomTom named POI survives selecting the search result", () => {
  const result = toResult({ type: "POI", poi: { name: "Example Medical Centre" }, address: { freeformAddress: "Example Road, Example City" }, position: {lat: 33.7, lon: 73.1} });
  assert.equal(result?.primary, "Example Medical Centre");
  assert.equal(result?.label, "Example Medical Centre, Example Road, Example City");
  assert.equal(result?.lat, 33.7);
  assert.equal(result?.lng, 73.1);
  assert.equal(toResult({poi: {name: "Invalid"}, position: { lat: null as any, lon: null as any }}), null);
});
test("nearby landmark only uses actual bounded provider coordinates and nearest named POI", () => {
  const nearby = { poi: { name: "Example Medical Centre" }, position: { lat: 33.7003, lon: 73.1 } };
  const far = { poi: { name: "Faraway Shop" }, position: { lat: 33.75, lon: 73.1 }, dist: 1 };
  assert.equal(closestLandmark([far, nearby], 33.7, 73.1)?.name, "Example Medical Centre");
  assert.equal(closestLandmark([far], 33.7, 73.1), null);
  assert.equal(closestLandmark([{ poi: { name: "Unknown" } }], 33.7, 73.1), null);
});
