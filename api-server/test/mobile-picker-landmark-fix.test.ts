import assert from "node:assert/strict";
import test from "node:test";
import { normalizePickedMedia, localMediaUri } from "../../athoo-app/utils/pickedMedia.ts";
import { chooseDetailedAddress, describeNearbyLandmark } from "../../athoo-app/services/addressDetails.ts";
import { pinPosition, showSelectedPin } from "../../athoo-app/services/mapPinLayout.ts";
import { readFileSync } from "node:fs";

test("modern and legacy picker results retain real file URI, mime and asset identity", () => {
  const video = { uri: " content://gallery/video/14 ", mimeType: "video/mp4", assetId: "video-14" };
  assert.deepEqual(normalizePickedMedia({ canceled: false, assets: [video] }), { canceled: false, assets: [{ ...video, uri: video.uri.trim() }] });
  const old = normalizePickedMedia({ cancelled: false, uri: "/var/mobile/photo.jpg", type: "image" });
  assert.equal(old?.assets?.[0].uri, "file:///var/mobile/photo.jpg");
  assert.deepEqual(normalizePickedMedia({ canceled: true, assets: null }), { canceled: true, assets: null });
  assert.deepEqual(normalizePickedMedia({ cancelled: true }), { canceled: true, assets: null });
});
test("500 invalid or mixed picker selections never become partial uploads or remote reads", () => {
  for (let i=0; i<500; i++) {
    for (const uri of [undefined, null, "", " ", "https://example.test/file", "content://", "file://", "asset-id", "javascript:alert(1)"]) {
      assert.equal(localMediaUri(uri), null);
      assert.equal(normalizePickedMedia({ canceled: false, assets: [{ uri: "file:///cache/valid.jpg" }, { uri }] }), null);
    }
  }
  assert.equal(localMediaUri("ph://some-identifier"), "ph://some-identifier");
  assert.equal(localMediaUri("blob:https://example.test/valid"), "blob:https://example.test/valid");
});
test("nearby landmark label preserves the street and does not imply exact physical presence", () => {
  const address = chooseDetailedAddress("12 Example Road, Example City", null, 33.7, 73.1);
  assert.equal(describeNearbyLandmark(address, { name: "Example Medical Centre", distanceMeters: 73 }).label, "Near Example Medical Centre, 12 Example Road, Example City");
  assert.deepEqual(describeNearbyLandmark(address, { name: "Faraway Centre", distanceMeters: 151 }), address);
  assert.deepEqual(describeNearbyLandmark(address, { name: "Faraway Centre", distanceMeters: NaN }), address);
  const named = chooseDetailedAddress("12 Example Road, Example City", { name: "Example Medical Centre", city: "Example City" }, 33.7, 73.1);
  assert.match(named.label, /Example Medical Centre/);
  const plusCode = chooseDetailedAddress(null, {name:"M48X+2F", city:"Example City"}, 33.7, 73.1);
  assert.doesNotMatch(plusCode.label, /M48X\+2F/);
});
test("live GPS dot is centered, and only coincident current selection hides the red pin", () => {
  const point = {latitude: 33.7, longitude: 73.1};
  assert.equal(showSelectedPin(point, point, true), false);
  assert.equal(showSelectedPin(point, point, false), true);
  assert.equal(showSelectedPin(point, {latitude: 33.71, longitude: 73.1}, true), true);
  const dot = pinPosition(180, 110, "live");
  assert.equal(dot.left + dot.width / 2, 180);
  assert.equal(dot.top + dot.height / 2, 110);
  const map = readFileSync(new URL("../../athoo-app/components/maps/AthooInteractiveMap.tsx", import.meta.url), "utf8");
  assert.match(map, /id="athoo-live-user-dot" type="circle"/);
  assert.match(map, /id: "live-user", kind: "live"/);
  const search = readFileSync(new URL("../../athoo-app/app/(customer)/(tabs)/search.tsx", import.meta.url), "utf8");
  assert.match(search, /selectedIsCurrentLocation=\{pickedLocationSource === "current"\}/);
  assert.ok(search.indexOf("<AthooInteractiveMap") < search.indexOf("{loadingProviders || (providerLoadError"));
});
