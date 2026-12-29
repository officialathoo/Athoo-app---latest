import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { openResetChallenge, sealResetChallenge, isSealedResetChallenge, GENERIC_RESET_CODE_ERROR } from "../src/lib/resetChallenge.ts";
import { readFileSync } from "node:fs";

const secret = "isolated-test-reset-challenge-secret";
test("opaque reset challenges have fixed-length randomized authenticated envelopes", () => {
  const id = randomUUID();
  const first = sealResetChallenge(id, secret);
  const retry = sealResetChallenge(id, secret);
  const decoy = sealResetChallenge(null, secret);
  assert.equal(first.length, retry.length);
  assert.equal(first.length, decoy.length);
  assert.notEqual(first, retry);
  assert.ok(!first.includes(id));
  assert.ok(isSealedResetChallenge(first));
  assert.equal(openResetChallenge(first, secret), id);
  assert.equal(openResetChallenge(retry, secret), id);
  assert.notEqual(openResetChallenge(decoy, secret), id);
  assert.equal(openResetChallenge(first, "another-secret"), null);
  const i = first.indexOf(":") + 8;
  assert.equal(openResetChallenge(first.slice(0, i) + (first[i] === "A" ? "B" : "A") + first.slice(i + 1), secret), null);
  assert.equal(openResetChallenge(first + "A", secret), null);
  assert.equal(openResetChallenge("reset-challenge:03000000001", secret), null);
  assert.equal(GENERIC_RESET_CODE_ERROR.code, "OTP_INVALID");
});

test("both password recovery send handlers issue opaque challenges and never expose a decoy OTP or phone", () => {
  for (const filename of ["auth.ts", "authSelectedRecovery.ts"]) {
    const source = readFileSync(new URL("../src/routes/" + filename, import.meta.url), "utf8");
    const send = source.slice(source.indexOf('router.post("/forgot-password/send-otp"'));
    assert.match(send, /userId: sealResetChallenge\(challengeOtpId\)/);
    assert.match(send, /reservation\.ok \? reservation\.id : reservation\.existingId/);
    assert.match(send, /isDev && user && otpId/);
    assert.doesNotMatch(send, /userId: `reset-challenge:\$\{normalizedPhone\}`/);
  }
});
