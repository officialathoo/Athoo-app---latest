import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
const read = (path: string) => readFileSync(resolve(import.meta.dirname, "../..", path), "utf8");

test("provider details and reviews distinguish failed requests from genuinely missing data", () => {
  const source = read("athoo-app/app/(customer)/provider-detail.tsx");
  assert.match(source, /providerRequest.current === request/);
  assert.match(source, /status !== 404/);
  assert.match(source, /loadError \? "Unable to load provider" : "Provider not found"/);
  assert.match(source, /ScreenListSkeleton label="Loading provider profile/);
  assert.match(source, /ScreenListSkeleton label="Loading provider reviews/);
  assert.match(source, /reviewsError \? /);
  assert.match(source, /chatInFlight.current = true;[\s\S]*await getOrCreateChat[\s\S]*finally \{\s*chatInFlight.current = false/);
});

test("commission loading skeleton and synchronous submit lock preserve backend idempotency", () => {
  const source = read("athoo-app/app/(provider)/pay-commission.tsx");
  assert.match(source, /ScreenListSkeleton label=/);
  assert.match(source, /if \(submitInFlightRef.current\) return;/);
  assert.match(source, /submitInFlightRef.current = true;[\s\S]*await api.submitCommissionPayment[\s\S]*clientRequestId: requestIdRef.current/);
  assert.match(source, /finally \{\s*submitInFlightRef.current = false/);
});
