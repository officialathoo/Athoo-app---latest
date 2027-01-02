import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyConnectedPhoneOtp } from "../../scripts/tools/connected-otp-proof.mjs";

function fixture(body: Record<string, unknown>, status = 200) {
  const requests: { name: string; endpoint: string; options: any }[] = [];
  const failures: string[] = [];
  const record: { body: unknown } = { body };
  const apiRequest = async (name: string, endpoint: string, options: any) => {
    requests.push({ name, endpoint, options });
    return { response: { status }, body, record };
  };
  const requireCondition = (condition: unknown, message: string) => { if (!condition) failures.push(message); };
  return { requests, failures, record, apiRequest, requireCondition };
}
const identity = { phone: "03000000001", role: "customer" };

test("connected OTP admission cannot certify real provider delivery", async () => {
  const f = fixture({ success: true });
  await verifyConnectedPhoneOtp({ ...identity, code: "", ...f });
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].endpoint, "/api/auth/send-otp");
  assert.match(f.failures.join(" "), /not delivery proof/);
  assert.deepEqual(f.record.body, { accepted: true, codePresent: false });
});

test("a received code is verified without sending a replacement; credentials and profile are omitted from evidence", async () => {
  const f = fixture({ success: true, token: "synthetic-token", refreshToken: "synthetic-refresh", user: { role: "customer", phone: "03000000001" } });
  await verifyConnectedPhoneOtp({ ...identity, code: "1234", ...f });
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].endpoint, "/api/auth/verify-otp");
  assert.equal(JSON.parse(f.requests[0].options.body).code, "1234");
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.record.body, { success: true, tokenPresent: true, roleMatches: true });
});

test("wrong proof and accidental OTP disclosure fail without recording the code", async () => {
  const wrong = fixture({ error: "Invalid", code: "OTP_INVALID" }, 400);
  await verifyConnectedPhoneOtp({ ...identity, code: "1234", ...wrong });
  assert.match(wrong.failures.join(" "), /proof failed/);
  const exposed = fixture({ success: true, code: "1234" });
  await verifyConnectedPhoneOtp({ ...identity, code: "", ...exposed });
  assert.match(exposed.failures.join(" "), /exposed the verification code/);
  assert.deepEqual(exposed.record.body, { accepted: true, codePresent: true });
});

test("missing controlled account and malformed receipt never call an external service", async () => {
  const f = fixture({});
  await verifyConnectedPhoneOtp({ ...identity, phone: "", code: "", ...f });
  await verifyConnectedPhoneOtp({ ...identity, code: "invalid", ...f });
  assert.equal(f.requests.length, 0);
  assert.equal(f.failures.length, 2);
});
