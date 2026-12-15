import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

test("the production API sends and verifies a registration OTP with a non-UTC database session", async (t) => {
  let deliveredMessage;
  const transport = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    deliveredMessage = { url: req.url, key: req.headers.apikey, ...JSON.parse(Buffer.concat(chunks).toString()) };
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ key: { id: "ci-evolution-message" } }));
  });
  transport.listen(0, "127.0.0.1");
  await once(transport, "listening");
  t.after(() => new Promise((resolve) => transport.close(resolve)));

  const port = 18001;
  const base = `http://127.0.0.1:${port}`;
  const api = spawn(process.execPath, [fileURLToPath(new URL("../../dist/index.mjs", import.meta.url))], {
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      TRUST_PROXY: "1",
      OTP_DELIVERY_CHANNELS: "evolution_whatsapp",
      EVOLUTION_API_BASE_URL: `http://127.0.0.1:${transport.address().port}`,
      EVOLUTION_API_KEY: "ci-evolution-only",
      EVOLUTION_INSTANCE: "Athoo",
      EVOLUTION_OTP_MESSAGE_TEMPLATE: "Your code is {code}.",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(api, "exit");
  t.after(async () => {
    api.kill("SIGTERM");
    await exited;
  });

  let healthy = false;
  for (let attempt = 0; attempt < 40 && !healthy && api.exitCode === null; attempt++) {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    healthy = Boolean(response?.ok);
    if (response) await response.body?.cancel();
    if (!healthy) await setTimeout(250);
  }
  assert.ok(healthy, "the isolated API started with the migrated database");

  const publicHealth = await (await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })).json();
  assert.equal(publicHealth.queue.provider, "postgres");
  if (process.env.RATE_LIMIT_STORE === "redis") {
    assert.deepEqual(publicHealth.rateLimit, { provider: "redis", ready: true, sharedAcrossInstances: true });
  }
  assert.equal(Object.hasOwn(publicHealth.queue, "handlers"), false);
  const deepHealth = await (await fetch(`${base}/api/healthz/deep`, { signal: AbortSignal.timeout(1000) })).json();
  assert.equal(deepHealth.checks.database.ok, true);
  assert.equal(Object.hasOwn(deepHealth.checks.queue, "handlers"), false);

  async function request(path, body) {
    const response = await fetch(`${base}/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return [response.status, await response.json()];
  }

  const details = { phone: "03000000004", purpose: "registration", role: "customer" };
  const [sendStatus, sent] = await request("send-otp", details);
  assert.equal(sendStatus, 200, sent.code);
  assert.deepEqual(sent.deliveryChannels, ["evolution_whatsapp"]);
  assert.equal(Object.hasOwn(sent, "code"), false);
  assert.equal(deliveredMessage?.url, "/message/sendText/Athoo");
  assert.equal(deliveredMessage?.number, "923000000004");
  assert.equal(deliveredMessage?.key, "ci-evolution-only");
  const code = deliveredMessage?.text.match(/\b[0-9]{4}\b/)?.[0];
  assert.ok(code);
  const [verifyStatus, verified] = await request("verify-otp", { ...details, code });
  assert.equal(verifyStatus, 200, verified.code);
  assert.equal(verified.isNewUser, true);
  assert.ok(verified.registrationToken);

  const { Pool } = createRequire(new URL("../../../lib/db/package.json", import.meta.url))("pg");
  const bcrypt = createRequire(new URL("../../package.json", import.meta.url))("bcryptjs");
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => database.end());
  const fixturePassword = "isolated-commission-test-only";
  const passwordHash = await bcrypt.hash(fixturePassword, 4);
  const providerId = "isolated-payment-provider";
  await database.query(
    `INSERT INTO users (id, name, phone, role, public_id, password, is_blocked, is_available, pending_commission, blocked_reason, admin_role)
     VALUES ($1, 'CI provider', '03000000006', 'provider', 'P00003', $2, true, false, 500,
            'Your Athoo commission is overdue. Please clear your balance.', null),
            ('isolated-payment-admin', 'CI finance admin', '03000000007', 'admin', 'A00001', $2, false, false, 0, null, 'super_admin'),
            ('isolated-lockout-admin', 'CI lockout admin', '03000000008', 'admin', 'A00002', $2, false, false, 0, null, 'super_admin'),
            ('isolated-support-admin', 'CI support admin', '03000000009', 'admin', 'A00003', $2, false, false, 0, null, 'support')`,
    [providerId, passwordHash],
  );

  async function apiRequest(path, { body, token, method, device = "isolated-provider-device" } = {}) {
    const response = await fetch(base + "/api" + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: {
        "content-type": "application/json", "x-forwarded-proto": "https", "x-athoo-device-id": device,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, headers: response.headers, payload: await response.json() };
  }

  await t.test("an overdue provider can submit a receipt and regain access only after approval", async () => {
    const proof = `/objects/uploads/private/${providerId}/2026-12-15/fixture-commission-payment-receipt.png`;
    await database.query("INSERT INTO payment_accounts (id, label, account_title, account_number) VALUES ('fixture-account', 'CI bank', 'CI account', '0000')");
    await database.query(
      `INSERT INTO upload_security_records (
         object_path, quarantine_path, scan_path, owner_id, scope, original_name,
         declared_content_type, detected_content_type, declared_size, actual_size, sha256, scan_status, expires_at
       ) VALUES ($1, $2, $3, $4, 'private', 'commission-payment-receipt.png',
         'image/png', 'image/png', 20, 20, $5, 'clean', now() + interval '1 day')`,
      [proof, `/objects/uploads/quarantine/incoming/${providerId}/receipt`,
        `/objects/uploads/quarantine/locked/${providerId}/receipt`, providerId, "f".repeat(64)],
    );

    const signed = await apiRequest("/auth/login", { body: { identifier: "03000000006", role: "provider", password: fixturePassword } });
    assert.equal(signed.status, 200);
    assert.equal(signed.payload.user.commissionRestricted, true);
    const token = signed.payload.token;
    const restricted = await apiRequest("/bookings", { token });
    assert.equal(restricted.status, 403);
    assert.equal(restricted.payload.code, "COMMISSION_PAYMENT_REQUIRED");
    assert.equal((await apiRequest("/payments/accounts", { token })).status, 200);
    assert.equal((await apiRequest("/storage/uploads/request-url", {
      token, body: { name: "profile.png", contentType: "image/png", size: 20, scope: "private" },
    })).status, 403);

    const submitted = await apiRequest("/payments", {
      token, body: { accountId: "fixture-account", amount: 500, reference: "fixture-reference", clientRequestId: "fixture-key", screenshotUrl: proof },
    });
    assert.equal(submitted.status, 201);
    assert.equal((await apiRequest("/bookings", { token })).status, 403);
    const device = "isolated-admin-device";
    const admin = await apiRequest("/auth/admin-login", { device, body: { identifier: "03000000007", password: fixturePassword } });
    assert.equal(admin.status, 200);
    const approved = await apiRequest(`/admin/payments/commission/${submitted.payload.payment.id}/approve`, {
      token: admin.payload.token, device, body: {},
    });
    assert.equal(approved.status, 200);
    const profile = await apiRequest("/auth/me", { token });
    assert.equal(profile.payload.user.pendingCommission, 0);
    assert.equal(profile.payload.user.commissionRestricted, false);
    assert.equal(profile.payload.user.isAvailable, false);
    assert.equal((await apiRequest("/bookings", { token })).status, 200);

    const activityPath = `/admin/users/${providerId}/activity`;
    const fullActivity = await apiRequest(activityPath, { token: admin.payload.token, device });
    assert.equal(fullActivity.status, 200);
    assert.equal(fullActivity.payload.capabilities.finance, true);
    assert.equal(fullActivity.payload.commissions.length, 1);
    assert.ok(fullActivity.payload.loginHistory.length > 0);
    const supportDevice = "isolated-support-device";
    const support = await apiRequest("/auth/admin-login", {
      device: supportDevice, body: { identifier: "03000000009", password: fixturePassword },
    });
    assert.equal(support.status, 200);
    const restrictedActivity = await apiRequest(activityPath, { token: support.payload.token, device: supportDevice });
    assert.equal(restrictedActivity.status, 200);
    assert.equal(restrictedActivity.headers.get("cache-control"), "no-store");
    assert.equal(restrictedActivity.payload.capabilities.support, true);
    for (const section of ["finance", "audit", "verification"]) {
      assert.equal(restrictedActivity.payload.capabilities[section], false);
    }
    for (const collection of ["commissions", "invoices", "withdrawals", "loginHistory", "auditTrail", "documents", "rateRequests"]) {
      assert.deepEqual(restrictedActivity.payload[collection], [], collection);
    }
    assert.equal(restrictedActivity.payload.user.id, providerId);
    const supportBooking = await apiRequest("/bookings/permission-test-booking/status", {
      method: "PATCH", token: support.payload.token, device: supportDevice, body: { status: "cancelled" },
    });
    assert.equal(supportBooking.status, 403);
    assert.equal(supportBooking.payload.code, "PERMISSION_REQUIRED");
    assert.equal((await apiRequest("/bookings", { token: support.payload.token, device: supportDevice })).status, 200);
  });

  await t.test("concurrent failed admin sign-ins trigger the account lock", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => apiRequest("/auth/admin-login", {
      device: "isolated-lockout-device",
      body: { identifier: "03000000008", password: "wrong-fixture-password" },
    })));
    assert.deepEqual(results.map(({ status }) => status).sort(), [401, 401, 401, 401, 423]);
    const { rows: [admin] } = await database.query(
      "SELECT admin_locked_until IS NOT NULL AS locked FROM users WHERE id = 'isolated-lockout-admin'",
    );
    assert.equal(admin.locked, true);
  });
});
