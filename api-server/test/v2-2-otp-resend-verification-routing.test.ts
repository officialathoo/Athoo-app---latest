import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

function source(rel: string): string {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

test("authenticated user can open email verification from profile", () => {
  const layout = source("athoo-app/app/_layout.tsx");
  const preferences = source("athoo-app/app/email-preferences.tsx");

  assert.ok(layout.includes('pathname === "/auth/email-verification"'));
  assert.ok(preferences.includes("Verify Email Now"));
});

test("email verification has send and resend cooldown UX", () => {
  const text = source("athoo-app/app/auth/email-verification.tsx");

  assert.ok(text.includes("Send verification code"));
  assert.ok(text.includes("Resend verification email"));
  assert.ok(text.includes("resendIn"));
});

test("forgot password has expiry and resend UX", () => {
  const mobile = source("athoo-app/app/auth/forgot-password.tsx");
  const backend = source("api-server/src/routes/auth.ts");

  assert.ok(mobile.includes("otpExpiresIn"));
  assert.ok(mobile.includes("otpResendIn"));
  assert.ok(mobile.includes("Resend OTP"));
  assert.ok(backend.includes("if (reservation.ok) otpId = reservation.id;"));
  assert.ok(backend.includes("resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS"));
});

test("selected login OTP channel stays on the selected contact method", () => {
  const login = source("athoo-app/app/auth/login.tsx");
  const delivery = source("api-server/src/lib/otpDelivery.ts");

  assert.ok(login.includes('otpChannel === "phone"'));
  assert.ok(login.includes('await sendOtp(phone.trim(), "login", roleValue)'));
  assert.ok(login.includes('await sendEmailOtp(email.trim().toLowerCase(), roleValue)'));
  assert.ok(delivery.includes('!hasExplicitChannels && args.purpose === "login"'));
  assert.ok(delivery.includes('if (args.purpose === "registration") return channel !== "email";'));
  assert.ok(delivery.includes('return channel !== "email";'));
});

test("password reset OTP stays on email or mobile based on entered contact", () => {
  const selectedRecovery = source("api-server/src/routes/authSelectedRecovery.ts");
  const routes = source("api-server/src/routes/index.ts");

  assert.ok(routes.indexOf('router.use("/auth", authSelectedRecoveryRouter)') < routes.indexOf('router.use("/auth", authRouter)'));
  assert.ok(selectedRecovery.includes('const selectedContact = rawInput.includes("@") ? "email" : "mobile";'));
  assert.ok(selectedRecovery.includes('selectedContact === "email"'));
  assert.ok(selectedRecovery.includes('["email"]'));
  assert.ok(selectedRecovery.includes('["evolution_whatsapp", "whatsapp_cloud", "http_sms"]'));
});

test("account action OTP has expiry and resend cooldown", () => {
  const text = source("athoo-app/components/screens/AccountActionVerificationModal.tsx");

  assert.ok(text.includes("const [expiresIn, setExpiresIn]"));
  assert.ok(text.includes("const [resendIn, setResendIn]"));
  assert.ok(text.includes('tr("Resend in {{seconds}}s"'));
  assert.ok(text.includes("code.length !== 6 || expiresIn === 0"));
  assert.ok(text.includes('setError(tr("Code expired. Request a new OTP."))'));
});

test("all active OTP interfaces expose resend behavior", () => {
  assert.ok(source("athoo-app/app/auth/login.tsx").includes("Resend OTP"));
  assert.ok(source("athoo-app/app/auth/register.tsx").includes("Resend OTP"));
  assert.ok(source("athoo-app/app/auth/provider-register.tsx").includes("onResend="));
  assert.ok(source("athoo-app/components/ui/OtpModal.tsx").includes("Resend OTP"));
  assert.ok(source("athoo-app/app/auth/email-verification.tsx").includes("Resend verification email"));
  assert.ok(source("athoo-app/app/auth/forgot-password.tsx").includes("Resend OTP"));
  assert.ok(source("athoo-app/components/screens/AccountActionVerificationModal.tsx").includes("resendIn"));
});

test("email OTP login admits public requests uniformly while refusing unverified or unknown delivery", () => {
  const backend = source("api-server/src/routes/auth.ts");

  const send = backend.slice(backend.indexOf('router.post("/email/send-otp"'), backend.indexOf('router.post("/email/verification/send"'));
  assert.ok(send.includes('publicEmailAdmission(email, "login")'));
  assert.ok(send.includes("!user.emailVerified"));
  assert.ok(send.includes("return res.json(accepted)"));
  assert.ok(send.includes('purpose: "login"'));
});

test("password recovery preserves account enumeration protection", () => {
  const backend = source("api-server/src/routes/auth.ts");
  const selectedRecovery = source("api-server/src/routes/authSelectedRecovery.ts");

  assert.ok(backend.includes("eq(usersTable.emailVerified, true)"));
  assert.ok(backend.includes("If an account matches those details, a reset OTP has been sent."));
  assert.ok(selectedRecovery.includes("eq(usersTable.emailVerified, true)"));
  assert.ok(selectedRecovery.includes("If an account matches those details, a reset OTP has been sent."));
});


test("public email verification proves mailbox ownership without creating a session", () => {
  const backend = source("api-server/src/routes/auth.ts");

  const sendStart = backend.indexOf('router.post("/email/verification/send"');
  const verifyStart = backend.indexOf('router.post("/email/verification/verify"');
  const loginVerifyStart = backend.indexOf('router.post("/email/verify-otp"', verifyStart);

  assert.ok(sendStart >= 0);
  assert.ok(verifyStart > sendStart);
  assert.ok(loginVerifyStart > verifyStart);

  const verifySegment = backend.slice(verifyStart, loginVerifyStart);

  assert.ok(verifySegment.includes('purpose: "verify_email"'));
  assert.ok(verifySegment.includes("markCurrentEmailVerified"));
  assert.ok(source("api-server/src/lib/emailAuth.ts").includes("emailVerified: true"));
  assert.equal(verifySegment.includes("issueSession("), false);
});

test("public email verification send and verify endpoints are rate limited", () => {
  const app = source("api-server/src/app.ts");

  assert.ok(app.includes('/api/auth/email/verification/send'));
  assert.ok(app.includes('/api/auth/email/verification/verify'));
  assert.ok(app.includes("public-email-verification-send"));
  assert.ok(app.includes("public-email-verification-verify"));
});

test("email OTP login offers Verify Email Now without account disclosure and supports legacy backend", () => {
  const login = source("athoo-app/app/auth/login.tsx");
  const authContext = source("athoo-app/context/AuthContext.tsx");

  assert.ok(login.includes("EMAIL_NOT_VERIFIED"));
  assert.ok(login.includes("Verify Email Now"));
  assert.ok(login.includes('testID="login-email-verification"'));
  assert.ok(login.includes("onPress={openEmailVerification}"));
  assert.ok(login.includes('mode: "login"'));
  assert.ok(authContext.includes("errorCode"));
});

test("email verification screen supports unauthenticated login verification", () => {
  const screen = source("athoo-app/app/auth/email-verification.tsx");
  const client = source("athoo-app/services/api.ts");

  assert.ok(screen.includes("publicLoginVerification"));
  assert.ok(screen.includes("sendPublicEmailVerification"));
  assert.ok(screen.includes("verifyPublicEmailVerification"));
  assert.ok(client.includes("/api/auth/email/verification/send"));
  assert.ok(client.includes("/api/auth/email/verification/verify"));
});

test("forgot password recovery respects selected account role", () => {
  const mobile = source("athoo-app/app/auth/forgot-password.tsx");
  const backend = source("api-server/src/routes/auth.ts");
  const selectedRecovery = source("api-server/src/routes/authSelectedRecovery.ts");

  assert.ok(mobile.includes("role: safeRole"));
  assert.ok(backend.includes("role: rawRole"));
  assert.ok(selectedRecovery.includes("role: rawRole"));
  assert.ok(backend.includes('code: "ROLE_REQUIRED"'));
  assert.ok(selectedRecovery.includes('code: "ROLE_REQUIRED"'));
  const roleBindings = backend.match(/expectedRole \? eq\(usersTable\.role, expectedRole\) : undefined/g) || [];
  const selectedRoleBindings = selectedRecovery.match(/expectedRole \? eq\(usersTable\.role, expectedRole\) : undefined/g) || [];
  assert.ok(roleBindings.length >= 2);
  assert.ok(selectedRoleBindings.length >= 2);
  assert.ok(backend.includes("If an account matches those details, a reset OTP has been sent."));
});
