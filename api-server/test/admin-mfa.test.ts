import assert from "node:assert/strict";
import test from "node:test";
import { adminMfaPolicy, decodeAdminTotpSecret, matchAdminTotpStep } from "../src/lib/adminMfa.ts";

const rfcExample = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("admin TOTP uses 30-second steps with one adjacent step of clock tolerance", () => {
  const secret = decodeAdminTotpSecret(rfcExample);
  assert.ok(secret);
  assert.equal(matchAdminTotpStep("287082", secret, 59_000), 1);
  assert.equal(matchAdminTotpStep("287082", secret, 60_000), 1);
  assert.equal(matchAdminTotpStep("287082", secret, 90_000), null);
  assert.equal(matchAdminTotpStep(287082, secret, 59_000), null);
});

test("admin enrollment requires a valid and individually assigned secret", () => {
  const configured = { ADMIN_TOTP_SECRETS_JSON: JSON.stringify({ admin: rfcExample, invalid: "short" }) };
  assert.equal(adminMfaPolicy("admin", configured).required, true);
  assert.equal(adminMfaPolicy("admin", configured).secret?.length, 20);
  assert.deepEqual(adminMfaPolicy("invalid", configured), { required: true, secret: null });
  assert.deepEqual(adminMfaPolicy("other", configured), { required: false, secret: null });
  assert.deepEqual(adminMfaPolicy("other", { ADMIN_MFA_REQUIRED: "true" }), { required: true, secret: null });
  assert.deepEqual(adminMfaPolicy("other", { ADMIN_TOTP_SECRETS_JSON: "invalid" }), { required: true, secret: null });
});
