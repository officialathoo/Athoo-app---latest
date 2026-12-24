import assert from "node:assert/strict";
import test from "node:test";
import { apiErrorToMessage } from "../../athoo-app/lib/apiError.ts";

test("an unreachable API does not imply the device is offline", () => {
  for (const failure of ["Network request failed", "Failed to fetch", "ENOTFOUND api.example.test"]) {
    assert.equal(apiErrorToMessage(new Error(failure)), "We couldn't connect to Athoo. Please try again shortly.");
  }
});

test("a missing API endpoint displays an app configuration message", () => {
  assert.equal(
    apiErrorToMessage(new Error("ATHOO_API_NOT_CONFIGURED: Set EXPO_PUBLIC_API_BASE_URL for native builds.")),
    "This build is missing its Athoo server configuration. Please update the app.",
  );
});
