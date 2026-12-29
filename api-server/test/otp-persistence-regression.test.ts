import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const authRoute = fs.readFileSync(new URL("../src/routes/auth.ts", import.meta.url), "utf8");

const reservation = fs.readFileSync(new URL("../src/lib/otpReservation.ts", import.meta.url), "utf8");

test("eligible phone OTP delivery confirms database persistence before dispatch", () => {
  assert.match(reservation, /insert\(otpsTable\)/);
  assert.match(reservation, /\.returning\(\{/);
  assert.match(reservation, /OTP persistence verification failed/);
  assert.match(authRoute, /authentication OTP persisted/);

  const insertIndex = authRoute.indexOf("await reserveAuthenticationOtp(");
  const dispatchIndex = authRoute.indexOf("await deliverAuthenticationOtp(", insertIndex);
  assert.ok(insertIndex >= 0 && dispatchIndex > insertIndex);
  assert.match(authRoute, /if \(!reservation\.ok\) return res\.json\(accepted\(\)\)/);
});
