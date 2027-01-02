import assert from "node:assert/strict";
import test from "node:test";
import { toResult, closestLandmark, structuredHouseAddress, toReverseAddress } from "../src/maps/providers/tomtom.ts";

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

test("explicit house and street address is structured without inventing location", () => {
  assert.deepEqual(structuredHouseAddress("House 7, Street 5, Burma Town, Islamabad"), {streetNumber:"7",streetName:"Street 5",municipality:"Islamabad",municipalitySubdivision:"Burma Town"});
  assert.equal(structuredHouseAddress("Burma Town, Islamabad"), null);
  assert.equal(structuredHouseAddress("House 7, Street 5"), null);
});
test("provider building and street precision require actual address fields", () => {
  const position = {lat:33.7,lon:73.1};
  assert.equal(toResult({type:"Point Address",position,address:{freeformAddress:"Burma Town, Islamabad",municipality:"Islamabad",municipalitySubdivision:"Burma Town"}})?.precision,"area");
  assert.equal(toResult({type:"Street",position,address:{streetName:"Street 5",municipality:"Islamabad",municipalitySubdivision:"Burma Town"}})?.precision,"street");
  const detailed = toReverseAddress({streetName:"Street 5",streetNumber:"7",neighbourhood:"Burma Town",municipality:"Islamabad",countryCode:"PK"});
  assert.equal(detailed?.precision,"building");
  assert.match(detailed?.address || "",/7 Street 5, Burma Town, Islamabad/);
});
