import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const read = (relative: string) =>
  fs.readFileSync(path.join(root, relative), "utf8").replace(/\r\n?/g, "\n");

test("Phase 30.2M migrates customer Search road metrics to the provider-id helper", () => {
  const search = read("athoo-app/app/(customer)/(tabs)/search.tsx");

  assert.match(
    search,
    /import \{ getProviderRouteMetricsBatch, resolveLocationAddress \} from "@\/services\/maps";/,
  );
  assert.match(search, /void getProviderRouteMetricsBatch\(userLat, userLng, candidates\)/);
  assert.doesNotMatch(search, /\bgetRouteMetricsBatch\(userLat, userLng, candidates\)/);
});

test("Phase 30.2M sends only provider ids from Search to secure route metrics", () => {
  const search = read("athoo-app/app/(customer)/(tabs)/search.tsx");

  assert.match(search, /\.map\(\(provider\) => provider\.id\)\s*\.join\("\|"\)/);
  assert.match(
    search,
    /const candidateIds = new Set\(routeCandidateKey\.split\("\|"\)\.filter\(Boolean\)\);/,
  );
  assert.match(search, /const candidates = Array\.from\(candidateIds\);/);

  const secureCallBlock = search.match(
    /const candidateIds = new Set\(routeCandidateKey[\s\S]*?getProviderRouteMetricsBatch\(userLat, userLng, candidates\)/,
  )?.[0] || "";

  assert.ok(secureCallBlock, "secure Search route-metrics call block was not found");
  assert.doesNotMatch(secureCallBlock, /\blat:\s*provider\.latitude/);
  assert.doesNotMatch(secureCallBlock, /\blng:\s*provider\.longitude/);
});

test("Phase 30.2M preserves bounded candidate selection for explicit nearby sorting without requesting display routes", () => {
  const search = read("athoo-app/app/(customer)/(tabs)/search.tsx");

  assert.match(search, /\.slice\(0, 12\)/);
  assert.match(search, /routeStatus: "pending"/);
  assert.match(search, /routeStatus: "routed"/);
  assert.match(search, /routeSource: "unavailable"/);
  assert.match(search, /sortBy !== "nearby"/);
  assert.match(search, /openExternalDirections/);
  assert.doesNotMatch(search, /km by road|Calculating road route|Road route unavailable/);
});