import assert from "node:assert/strict";
import test from "node:test";
import { resolveSignInProfile } from "../../athoo-app/lib/signInProfile.ts";

const active = {
  id: "test-provider",
  role: "provider",
  accountStatus: "active",
  inactivityState: "active",
  commissionRestricted: true,
};

test("password and OTP sign-in can reuse an active account profile and its restrictions", async () => {
  assert.equal(await resolveSignInProfile(active, "provider", async () => {
    throw new Error("Unexpected profile request");
  }), active);
});

test("older responses and returning inactive accounts still fetch the current profile", async () => {
  for (const profile of [undefined, { ...active, commissionRestricted: undefined }, { ...active, inactivityState: "restricted" }]) {
    let requests = 0;
    const result = await resolveSignInProfile(profile, "provider", async () => {
      requests += 1;
      return { user: active };
    });
    assert.equal(result, active);
    assert.equal(requests, 1);
  }
});

test("sign-in never adopts a profile for the wrong role", async () => {
  assert.equal(await resolveSignInProfile(active, "customer", async () => ({ user: active })), null);
});
