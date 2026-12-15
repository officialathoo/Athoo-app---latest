import assert from "node:assert/strict";
import { after, test } from "node:test";
import { pool } from "@workspace/db";
import { reserveAuthenticationOtp } from "../../src/lib/otpReservation";
import { deliverAuthenticationOtp } from "../../src/lib/otpDelivery";

after(() => pool.end());

test("PostgreSQL serializes competing OTP requests and rolls back failed replacement", async () => {
  const reservation = {
    phone: "03000000000",
    purpose: "registration",
    codeHash: "a".repeat(64),
    ttlSeconds: 600,
    cooldownSeconds: 45,
    maxAttempts: 5,
  } as const;
  const results = await Promise.all([
    reserveAuthenticationOtp({ ...reservation, id: "first", role: "customer" }),
    reserveAuthenticationOtp({ ...reservation, id: "second", role: "provider" }),
  ]);
  const [winner] = results.filter((result) => result.ok);
  const [cooldown] = results.filter((result) => !result.ok);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.ok(winner && cooldown && cooldown.retryAfterSeconds > 0);

  const otherPurpose = await reserveAuthenticationOtp({
    ...reservation, purpose: "password_reset", id: "reset", role: "customer",
  });
  assert.ok(otherPurpose.ok);

  await pool.query("UPDATE otps SET created_at = now() - interval '1 minute' WHERE id = $1", [winner.id]);
  await assert.rejects(reserveAuthenticationOtp({ ...reservation, id: winner.id, role: "customer" }));

  const beforeReplacement = await pool.query("SELECT used FROM otps WHERE id = $1", [winner.id]);
  assert.equal(beforeReplacement.rows[0].used, false);
  const replacement = await reserveAuthenticationOtp({ ...reservation, id: "replacement", role: "customer" });
  assert.ok(replacement.ok);

  const rows = await pool.query("SELECT id, used, invalidated_reason FROM otps ORDER BY id");
  assert.deepEqual(rows.rows, [
    { id: winner.id, used: true, invalidated_reason: "replaced_by_new_code" },
    { id: "replacement", used: false, invalidated_reason: null },
    { id: "reset", used: false, invalidated_reason: null },
  ]);
});

test("phone OTP delivery sends the expected provider request and disables redirects", async (t) => {
  Object.assign(process.env, {
    EVOLUTION_API_BASE_URL: "https://evolution.test",
    EVOLUTION_INSTANCE: "Athoo Test",
    EVOLUTION_API_KEY: "test-key",
    WHATSAPP_GRAPH_BASE_URL: "https://whatsapp.test",
    WHATSAPP_ACCESS_TOKEN: "test-token",
    WHATSAPP_PHONE_NUMBER_ID: "12345",
    SMS_PROVIDER: "http_json",
    SMS_HTTP_ENDPOINT: "https://sms.test/send",
  });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  for (const channel of ["evolution_whatsapp", "whatsapp_cloud", "http_sms"] as const) {
    const result = await deliverAuthenticationOtp({
      otpId: "delivery-test",
      phone: "03000000000",
      code: "1234",
      purpose: "registration",
      role: "customer",
      expiresMinutes: 10,
      deliveryChannels: [channel],
    });
    assert.deepEqual(result.deliveredChannels, [channel]);
  }

  const requests = fetchMock.mock.calls.map((call) => call.arguments as [string, RequestInit]);
  assert.deepEqual(requests.map(([, request]) => request.redirect), ["error", "error", "error"]);
  const [evolutionUrl, evolutionRequest] = requests[0];
  assert.equal(evolutionUrl, "https://evolution.test/message/sendText/Athoo%20Test");
  assert.equal(new Headers(evolutionRequest.headers).get("apikey"), "test-key");
  const body = JSON.parse(String(evolutionRequest.body));
  assert.equal(body.number, "923000000000");
  assert.match(body.text, /1234/);
});
