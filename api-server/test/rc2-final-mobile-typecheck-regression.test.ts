import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (path: string) => fs.readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("customer booking pin correction uses the selected service site; provider arrival requires fresh device GPS", () => {
  const source = read("athoo-app/app/(customer)/booking-detail.tsx");
  const provider = read("athoo-app/app/(provider)/job-detail.tsx");
  assert.match(source, /<LocationSearchPicker/);
  assert.match(source, /updateCustomerLocation\(bookingId, selection.latitude, selection.longitude/);
  assert.doesNotMatch(source, /getFastForegroundLocation/);
  assert.match(provider, /await getFastForegroundLocation\(/);
  assert.match(provider, /requireFresh: true/);
});

test("earnings translation mapping does not pass Array.map index as translation params", () => {
  const source = read("athoo-app/app/(provider)/earnings.tsx");
  assert.doesNotMatch(source, /\.map\(tr\)/);
  assert.match(source, /\.map\(\(month\) => tr\(month\)\)/);
});

test("directions wire response accepts configured providers and normalizes cache suffixes", () => {
  const source = read("athoo-app/services/maps.ts");
  const directions = read("athoo-app/services/roadDirections.ts");
  assert.match(source, /request<Partial<DirectionsResult>>/);
  assert.match(source, /return readRoadDirections\(data\)/);
  assert.match(directions, /data\.source\.trim\(\)\.replace\(\/-cache\$\/, ""\)/);
  assert.match(directions, /source: string/);
});
