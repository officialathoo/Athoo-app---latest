// Connected verification must distinguish request admission from actual delivery.
// Inject the request/check functions so the behavior can be verified without
// production accounts, messages, credentials or provider traffic.
export async function verifyConnectedPhoneOtp({ phone, role, code, apiRequest, requireCondition }) {
  if (!phone) {
    requireCondition(false, "Real authentication OTP delivery skipped; set CONNECTED_OTP_TEST_PHONE for a controlled registered test account");
    return;
  }
  if (!["customer", "provider"].includes(role)) {
    requireCondition(false, "Invalid controlled OTP test role");
    return;
  }
  const body = { phone, purpose: "login", role };
  if (code) {
    if (!/^\d{4}$/.test(code)) {
      requireCondition(false, "Controlled OTP proof must be a fresh four-digit code received through the configured channel");
      return;
    }
    // Use a previously received code without issuing another one. A successful
    // verification may replace sessions on this controlled test account.
    const proof = await apiRequest("authentication OTP delivery proof", "/api/auth/verify-otp", {
      method: "POST",
      headers: { "x-athoo-device-id": "connected-otp-proof-device" },
      body: JSON.stringify({ ...body, code }),
    });
    const success = proof.response?.status === 200 && proof.body?.success === true;
    const tokenPresent = typeof proof.body?.token === "string" && proof.body.token.length > 0;
    const roleMatches = proof.body?.user?.role === role;
    // Never include the proof code, session credentials or user profile in
    // connected release evidence, even on an unexpected response.
    if (proof.record) proof.record.body = { success, tokenPresent, roleMatches };
    requireCondition(success && tokenPresent && roleMatches, "Authentication OTP delivery proof failed; verify a fresh code from the controlled account");
    return;
  }
  const admission = await apiRequest("authentication OTP delivery request", "/api/auth/send-otp", {
    method: "POST", body: JSON.stringify(body),
  });
  const accepted = admission.response?.status === 200 && admission.body?.success === true;
  const codePresent = Object.hasOwn(admission.body || {}, "code");
  if (admission.record) admission.record.body = { accepted, codePresent };
  requireCondition(accepted, "Authentication OTP request was not accepted");
  requireCondition(!accepted || !codePresent, "Production OTP response exposed the verification code");
  requireCondition(false, "OTP request admission is not delivery proof. Receive the code on the controlled contact, then set CONNECTED_OTP_TEST_CODE and rerun before it expires.");
}
