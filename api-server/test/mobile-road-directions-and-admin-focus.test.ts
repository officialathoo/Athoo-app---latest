import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readRoadDirections, UNAVAILABLE_ROAD_ROUTE } from "../../athoo-app/services/roadDirections.ts";

const path = [{ latitude: 33.68, longitude: 73.04 }, { latitude: 33.71, longitude: 73.09 }];

test("straight-line fallback is never used as a road route, distance, or ETA", () => {
  assert.deepEqual(readRoadDirections({ source: "straight_line-cache", polyline: path, distanceKm: 2.5, durationMin: 7 }), UNAVAILABLE_ROAD_ROUTE);
  assert.deepEqual(readRoadDirections({ source: "tomtom", polyline: [path[0], { latitude: 100, longitude: 0 }] }), UNAVAILABLE_ROAD_ROUTE);
});

test("valid road coordinates and actual metrics are preserved", () => {
  assert.deepEqual(readRoadDirections({ source: "tomtom-cache", polyline: path, distanceKm: 4.1, durationMin: 12 }),
    { source: "tomtom", polyline: path, distanceKm: 4.1, durationMin: 12 });
});

test("controlled admin forms use a component identity that survives each keystroke", () => {
  for (const [page, form] of [["EmergencyContactsPage", "ContactForm"], ["NotificationTemplatesPage", "TemplateForm"]]) {
    const source = readFileSync(new URL(`../../admin-panel/src/pages/${page}.tsx`, import.meta.url), "utf8");
    const declaration = source.indexOf(`\nfunction ${form}({ form, setForm`);
    const screen = source.indexOf(`\nexport function ${page}`);
    assert.ok(declaration >= 0 && screen > declaration);
    assert.match(source.slice(screen), new RegExp(`<${form}\\s+form=\\{form\\}\\s+setForm=\\{setForm\\}`));
  }
});
