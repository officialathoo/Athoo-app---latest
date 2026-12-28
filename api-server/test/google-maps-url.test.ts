import assert from "node:assert/strict";
import test from "node:test";
import { googleMapsUrl } from "../../athoo-app/services/googleMapsUrl.ts";

test("Google Maps links are keyless, fixed-origin, escaped and target correct coordinates", () => {
  const pin = { latitude: 33.69, longitude: 73.05 };
  const search = new URL(googleMapsUrl("search", pin)!);
  assert.equal(search.origin, "https://www.google.com");
  assert.equal(search.pathname, "/maps/search/");
  assert.equal(search.searchParams.get("query"), "33.69,73.05");
  assert.equal(search.searchParams.get("api"), "1");
  const route = new URL(googleMapsUrl("directions", "House 10 & origin=evil, Islamabad")!);
  assert.equal(route.pathname, "/maps/dir/");
  assert.equal(route.searchParams.get("destination"), "House 10 & origin=evil, Islamabad");
  assert.equal(route.searchParams.get("origin"), null);
  assert.equal(route.searchParams.get("key"), null);
  assert.equal(route.searchParams.get("travelmode"), "driving");
});

test("Google Maps rejects invalid coordinates, blank or oversized input and injection controls", () => {
  for (const target of [{ latitude: 91, longitude: 0 }, { latitude: 0, longitude: -181 }, { latitude: NaN, longitude: 73 }, "", "x".repeat(501), "bad\naddress"]) {
    assert.equal(googleMapsUrl("directions", target), null);
  }
});
