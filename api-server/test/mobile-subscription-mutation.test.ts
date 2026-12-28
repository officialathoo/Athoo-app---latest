import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("customer and provider subscription flows guard upload, submit and cancellation, and refresh after stale GET", () => {
  const source = readFileSync(new URL("../../athoo-app/components/screens/SubscriptionScreen.tsx", import.meta.url), "utf8");
  assert.equal((source.match(/subscriptionGate\.acquire\(\)/g) || []).length, 6);
  assert.equal((source.match(/requestIdentity\.get\(JSON\.stringify\(payload\)/g) || []).length, 2);
  assert.equal((source.match(/generation !== loadGeneration\.current/g) || []).length, 2);
  assert.equal((source.match(/history\.some\(item => item\.status === "pending"\)/g) || []).length, 2);
  assert.equal((source.match(/await load\("mutation"\)/g) || []).length, 4);
  assert.equal((source.match(/You keep your Premium benefits until the current period ends\./g) || []).length, 2);
});
