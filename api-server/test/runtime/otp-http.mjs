import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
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
      INVOICE_VERIFICATION_SECRET: "isolated-ci-invoice-verification-testing-only",
      PUBLIC_API_BASE_URL: "https://isolated-invoice.example.test",
      OTP_DELIVERY_CHANNELS: "evolution_whatsapp",
      OTP_MAX_ATTEMPTS: "3",
      OTP_TTL_SECONDS: "120",
      ADMIN_MFA_REQUIRED: "false",
      ADMIN_TOTP_SECRETS_JSON: JSON.stringify({ "isolated-mfa-admin": "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" }),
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

  async function request(path, body, device = "isolated-registration-client") {
    const response = await fetch(`${base}/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https", "x-athoo-device-id": device },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return [response.status, await response.json()];
  }

  const details = { phone: "03000000004", purpose: "registration", role: "customer" };
  const [sendStatus, sent] = await request("send-otp", details);
  assert.equal(sendStatus, 200, sent.code);
  assert.equal(sent.success, true);
  assert.equal(Object.hasOwn(sent, "deliveryChannels"), false);
  assert.equal(Object.hasOwn(sent, "whatsappSent"), false);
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
  const journeyPassword = "isolated-ci-journey-password-only";
  const validRegistration = {
    name: "آزمائشی صارف", phone: details.phone, role: "customer",
    registrationToken: verified.registrationToken, termsAccepted: true, privacyAccepted: true, password: journeyPassword,
  };
  assert.equal((await request("register", { ...validRegistration, termsAccepted: "true" }))[0], 400);
  assert.equal((await request("register", { ...validRegistration, name: ["not text"] }))[0], 400);
  const [registrationStatus, registration] = await request("register", validRegistration);
  assert.equal(registrationStatus, 200, JSON.stringify(registration));
  assert.equal(registration.user.name, validRegistration.name);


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

  await t.test("customer and provider complete a booking through public API actions", async () => {
    const providerDevice = "isolated-journey-provider-device";
    const customerDevice = "isolated-registration-client";
    const signedCustomer = await apiRequest("/auth/login", {
      device: customerDevice, body: { identifier: details.phone, password: journeyPassword, role: "customer" },
    });
    assert.equal(signedCustomer.status, 200, JSON.stringify(signedCustomer.payload));
    const customer = { token: signedCustomer.payload.token, device: customerDevice };
    registration.token = customer.token;
    const signup = { phone: "03000000241", purpose: "registration", role: "provider" };
    const [sendStatus] = await request("send-otp", signup);
    assert.equal(sendStatus, 200);
    const otp = deliveredMessage?.text.match(/\b[0-9]{4}\b/)?.[0];
    assert.ok(otp);
    const [verifyStatus, verified] = await request("verify-otp", { ...signup, code: otp });
    assert.equal(verifyStatus, 200);
    const dateAfter = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    const [signupStatus, signedProvider] = await request("register", {
      name: "CI Journey Provider", phone: signup.phone, role: "provider",
      registrationToken: verified.registrationToken, termsAccepted: true, privacyAccepted: true,
      password: fixturePassword, fatherName: "CI Fixture", cnicNumber: "0000100000241",
      cnicLifetime: true, policeIssuedAt: dateAfter(-2), policeExpiresAt: dateAfter(30),
      services: ["Cleaning"], ratePerHour: 600,
    });
    assert.equal(signupStatus, 200, JSON.stringify(signedProvider));
    assert.equal(signedProvider.user.isAvailable, false);
    const providerId = signedProvider.user.id;
    // External identity-document review is a separate flow. Seed the approved
    // decision in the isolated database before exercising provider availability.
    await database.query(
      "UPDATE users SET verification_status = 'approved', is_verified = true, latitude = '33.70', longitude = '73.05' WHERE id = $1",
      [providerId],
    );
    const signed = await apiRequest("/auth/login", {
      device: providerDevice, body: { identifier: signup.phone, password: fixturePassword, role: "provider" },
    });
    assert.equal(signed.status, 200, JSON.stringify(signed.payload));
    const provider = { token: signed.payload.token, device: providerDevice };
    const availability = await apiRequest("/providers/availability", { ...provider, method: "PATCH", body: { isAvailable: true } });
    assert.equal(availability.status, 200, JSON.stringify(availability.payload));

    const discovery = await apiRequest(`/providers/${providerId}`, customer);
    assert.equal(discovery.status, 200, JSON.stringify(discovery.payload));
    const nextDate = dateAfter(2);
    const scheduledDate = new Date(`${nextDate}T12:00:00Z`).getUTCDay() === 0 ? dateAfter(3) : nextDate;
    const bookingInput = {
      providerId, clientRequestId: "journey-booking-one", service: "Cleaning",
      address: "CI service address, Islamabad", locationCity: "Islamabad", locationArea: "G-8", locationProvince: "Islamabad Capital Territory",
      locationCountryCode: "PK", locationSource: "map", locationConfirmedAt: new Date().toISOString(),
      pickedLat: 33.7, pickedLng: 73.05, scheduledDate, scheduledTime: "11:00 AM",
      price: 600, visitCharge: 100,
    };
    const booked = await apiRequest("/bookings", { ...customer, body: bookingInput });
    assert.ok([200, 201].includes(booked.status), JSON.stringify(booked.payload));
    const id = booked.payload.booking.id;
    const job = `/bookings/${id}`;
    const repeated = await apiRequest("/bookings", { ...customer, body: bookingInput });
    assert.equal(repeated.payload.booking.id, id);
    assert.equal(repeated.payload.duplicate, true);
    const accepted = await apiRequest(`${job}/status`, { ...provider, method: "PATCH", body: { status: "accepted" } });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.payload));
    assert.equal(accepted.payload.booking.status, "accepted");
    const open = await apiRequest("/chat", { ...customer, body: { otherUserId: providerId, bookingId: id } });
    assert.ok([200, 201].includes(open.status), JSON.stringify(open.payload));
    const messages = `/chat/${open.payload.chat.id}/messages`;
    const message = { text: "CI journey message", clientMessageId: "journey-text-one" };
    const sent = await apiRequest(messages, { ...customer, body: message });
    assert.ok([200, 201].includes(sent.status), JSON.stringify(sent.payload));
    assert.equal((await apiRequest(messages, { ...customer, body: message })).payload.duplicate, true);
    await database.query(
      `INSERT INTO messages (id, chat_id, sender_id, sender_name, text, created_at)
       SELECT 'journey-history-' || i, $1, $2, 'CI Fixture', 'CI older message',
              (now() AT TIME ZONE 'UTC') - (i || ' minutes')::interval
       FROM generate_series(1, 55) i`,
      [open.payload.chat.id, registration.user.id],
    );
    const inbox = await apiRequest(messages, provider);
    assert.equal(inbox.status, 200);
    assert.equal(inbox.payload.messages.length, 50);
    assert.equal(inbox.payload.messages.at(-1).id, sent.payload.message.id);

    const arrived = await apiRequest(`${job}/arrived`, { ...provider, body: { latitude: 33.7, longitude: 73.05, accuracy: 15 } });
    assert.equal(arrived.status, 200, JSON.stringify(arrived.payload));
    assert.ok(arrived.payload.booking.providerArrivedAt);
    const customerBooking = await apiRequest(job, customer);
    const start = customerBooking.payload.booking.startPin;
    assert.match(start, /^\d{4}$/);
    assert.ok(!(await apiRequest(job, provider)).payload.booking.startPin);
    const started = await apiRequest(`${job}/verify-start-pin`, { ...provider, body: { pin: start } });
    assert.equal(started.status, 200, JSON.stringify(started.payload));
    assert.equal(started.payload.booking.status, "in_progress");
    assert.equal((await apiRequest(job, customer)).payload.booking.jobStartedAt, started.payload.booking.jobStartedAt);
    assert.equal((await apiRequest(`${job}/generate-complete-pin`, { ...provider, body: {} })).status, 200);
    const complete = (await apiRequest(job, customer)).payload.booking.completePin;
    assert.match(complete, /^\d{4}$/);
    const finished = await apiRequest(`${job}/verify-complete-pin`, { ...provider, body: { pin: complete } });
    assert.equal(finished.status, 200, JSON.stringify(finished.payload));
    assert.equal(finished.payload.booking.status, "completed");

    const invoicePath = `/invoices/booking/${id}`;
    const issued = await apiRequest(invoicePath, customer);
    assert.equal(issued.status, 200, JSON.stringify(issued.payload));
    assert.match(issued.payload.invoice.verification.qrCodeDataUri, /^data:image\/svg\+xml;base64,/);
    assert.equal((await apiRequest(invoicePath, provider)).payload.invoice.invoiceNumber, issued.payload.invoice.invoiceNumber);
    const verificationUrl = new URL(issued.payload.invoice.verification.verificationUrl);
    const verifiedInvoice = await fetch(base + verificationUrl.pathname + verificationUrl.search, {
      headers: { "x-forwarded-proto": "https", accept: "text/html" },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(verifiedInvoice.status, 200);
    assert.match(await verifiedInvoice.text(), new RegExp(issued.payload.invoice.invoiceNumber));

    // Manual receipts are only simulated in the disposable CI database.
    const receipts = await Promise.all([
      apiRequest(`${job}/mark-paid`, { ...customer, body: {} }),
      apiRequest(`${job}/mark-received`, { ...provider, body: {} }),
      apiRequest(`${job}/mark-received`, { ...provider, body: {} }),
    ]);
    assert.deepEqual(receipts.map(receipt => receipt.status), [200, 200, 200]);
    const settled = (await apiRequest(job, customer)).payload.booking;
    assert.equal(settled.paymentStatus, "received");
    assert.ok(settled.paidAt && settled.receivedAt);
    assert.ok(Date.parse(settled.paidAt) <= Date.parse(settled.receivedAt), "payment time cannot be later than receipt");
    assert.equal((await apiRequest(invoicePath, customer)).payload.invoice.status, "paid");

    const reviewed = await apiRequest(`${job}/rate`, {
      ...customer, method: "PATCH", body: { rating: 5, review: "CI journey review" },
    });
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.payload));
    const reviews = await apiRequest(`/providers/${providerId}/reviews`);
    assert.equal(reviews.status, 200);
    assert.equal(reviews.payload.reviews.filter(review => review.review === "CI journey review").length, 1);
  });

  await t.test("admins update public invoice details and remove unused payment accounts", async () => {
    const device = "isolated-admin-device";
    const admin = await apiRequest("/auth/admin-login", {
      device, body: { identifier: "03000000007", password: fixturePassword },
    });
    assert.equal(admin.status, 200);
    const auth = { device, token: admin.payload.token };
    const invoiceBusiness = {
      name: "Athoo Fixture", address: "12 Fixture Business Road, Islamabad",
      website: "https://athoo.pk", instagram: "https://instagram.com/athoo_fixture",
    };
    const saveSettings = body => apiRequest("/admin/settings", { ...auth, method: "PATCH", body });
    assert.equal((await saveSettings({ invoiceBusiness: { instagram: "https://example.org/profile" } })).status, 400);
    const saved = await saveSettings({ invoiceBusiness });
    assert.equal(saved.status, 200, JSON.stringify(saved.payload));
    const visible = await apiRequest("/settings/public");
    assert.equal(visible.payload.settings.invoiceBusiness.address, invoiceBusiness.address);
    assert.equal(visible.payload.settings.invoiceBusiness.instagram, invoiceBusiness.instagram);
    assert.equal((await saveSettings({ invoiceBusiness: { instagram: "" } })).status, 200);
    assert.equal((await apiRequest("/settings/public")).payload.settings.invoiceBusiness.instagram, "");

    const body = { label: "CI unused payment account", accountTitle: "CI only", accountNumber: "0000", isActive: false };
    const created = await apiRequest("/admin/payments/accounts", { ...auth, body });
    assert.equal(created.status, 201, JSON.stringify(created.payload));
    const accountId = created.payload.account.id;
    const accountPath = `/admin/payments/accounts/${accountId}`;
    const existingQr = "/objects/uploads/shared/fixture-original-editor/2026-12-18/qr.png";
    await database.query("UPDATE payment_accounts SET qr_code_url = $1 WHERE id = $2", [existingQr, accountId]);
    const edited = await apiRequest(accountPath, { ...auth, method: "PATCH", body: { label: "Updated CI account", qrCodeUrl: existingQr } });
    assert.equal(edited.status, 200, JSON.stringify(edited.payload));
    assert.equal(edited.payload.account.label, "Updated CI account");
    assert.equal(edited.payload.account.qrCodeUrl, existingQr);
    const deleted = await apiRequest(accountPath, { ...auth, method: "DELETE" });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.payload.outcome, "deleted");
    const listed = await apiRequest("/admin/payments/accounts", auth);
    assert.ok(!listed.payload.accounts.some(account => account.id === accountId));
  });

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
    const supportSession = { token: support.payload.token, device: supportDevice };
    assert.equal((await apiRequest(`/storage${proof}`, supportSession)).status, 403);
    assert.equal((await apiRequest("/storage/objects/unclassified/archived.pdf", supportSession)).status, 404);
    const adminAccount = "/admin/users/isolated-payment-admin";
    assert.equal((await apiRequest(adminAccount, supportSession)).status, 404);
    assert.equal((await apiRequest(`${adminAccount}/activity`, supportSession)).status, 404);
    assert.deepEqual((await apiRequest("/admin/users?role=admin", supportSession)).payload.users, []);
    assert.deepEqual((await apiRequest("/admin/search?q=isolated-payment-admin", supportSession)).payload.results.users, []);
    assert.equal((await apiRequest(adminAccount, { token: admin.payload.token, device })).status, 200);
    const supportBooking = await apiRequest("/bookings/permission-test-booking/status", {
      method: "PATCH", token: support.payload.token, device: supportDevice, body: { status: "cancelled" },
    });
    assert.equal(supportBooking.status, 403);
    assert.equal(supportBooking.payload.code, "PERMISSION_REQUIRED");
    assert.equal((await apiRequest("/bookings", { token: support.payload.token, device: supportDevice })).status, 200);
  });

  await t.test("job completion applies customer and provider incentives exactly once to their respective bills", async () => {
    const billedProvider = "isolated-incentive-provider";
    const billedCustomer = "isolated-incentive-customer";
    await database.query(
      `INSERT INTO users (id, name, phone, role, public_id, password, is_available)
       VALUES ($1, 'CI incentive provider', '03000000231', 'provider', 'P30231', $3, true),
              ($2, 'CI incentive customer', '03000000232', 'customer', 'C30232', $3, false)`,
      [billedProvider, billedCustomer, passwordHash],
    );
    const device = "isolated-admin-device";
    const admin = await apiRequest("/auth/admin-login", { device, body: { identifier: "03000000007", password: fixturePassword } });
    assert.equal(admin.status, 200);
    const rule = await apiRequest("/admin/commission-incentives", {
      device, token: admin.payload.token, body: {
        name: "CI monthly incentive", isActive: true, audience: "selected", providerIds: [billedProvider],
        discountPercent: 10, completedJobsRequired: 10, minimumJobValue: 500, monthlyJobValueRequired: 5000,
      },
    });
    assert.equal(rule.status, 201, JSON.stringify(rule.payload));
    await database.query(
      `INSERT INTO bookings (id, customer_id, customer_name, customer_phone, provider_id, provider_name, provider_phone,
        service, address, scheduled_date, scheduled_time, status, price, visit_charge, job_completed_at)
       SELECT 'incentive-history-' || i, $1, 'CI customer', '03000000232', $2, 'CI provider', '03000000231',
        'Cleaning', 'CI address', '2026-12-16', '17:00', 'completed', 500, 0, now() AT TIME ZONE 'UTC'
        FROM generate_series(1, 10) i`,
      [billedCustomer, billedProvider],
    );
    await database.query(
      `INSERT INTO bookings (id, customer_id, customer_name, customer_phone, provider_id, provider_name, provider_phone,
        service, address, scheduled_date, scheduled_time, status, price, visit_charge, job_started_at,
        complete_pin, complete_pin_expires_at, promo_discount_type, promo_discount_value, promo_min_booking_value, promo_max_discount_amount)
       VALUES ('incentive-billing-job', $1, 'CI customer', '03000000232', $2, 'CI provider', '03000000231',
        'Cleaning', 'CI address', '2026-12-16', '17:00', 'in_progress', 500, 0, now() AT TIME ZONE 'UTC',
        '2468', (now() AT TIME ZONE 'UTC') + interval '10 minutes', 'fixed', 100, 500, 100)`,
      [billedCustomer, billedProvider],
    );
    const authDevice = "isolated-incentive-provider-device";
    const signed = await apiRequest("/auth/login", {
      device: authDevice, body: { identifier: "03000000231", role: "provider", password: fixturePassword },
    });
    assert.equal(signed.status, 200, JSON.stringify(signed.payload));
    const invalidWithdrawal = await apiRequest("/withdrawals", {
      device: authDevice, token: signed.payload.token, body: { amount: [500] },
    });
    assert.equal(invalidWithdrawal.status, 400);
    assert.match(invalidWithdrawal.payload.error, /whole-rupee/);
    const invalidCommission = await apiRequest("/payments", {
      device: authDevice, token: signed.payload.token, body: { amount: true },
    });
    assert.equal(invalidCommission.status, 400);
    assert.match(invalidCommission.payload.error, /positive whole number/);
    const http = () => apiRequest("/bookings/incentive-billing-job/verify-complete-pin", {
      device: authDevice, token: signed.payload.token, body: { pin: "2468" },
    });
    const attempts = await Promise.all([http(), http()]);
    const confirmed = attempts.filter(response => response.status === 200);
    assert.equal(confirmed.length, 1, JSON.stringify(attempts));
    assert.equal(confirmed[0].payload.booking.customerDiscountAmount, 100);
    assert.equal(confirmed[0].payload.booking.providerAmount, 455);
    const bookingPath = "/bookings/incentive-billing-job";
    const invoicePath = "/invoices/booking/incentive-billing-job";
    assert.equal((await apiRequest(bookingPath, { device: authDevice, token: signed.payload.token })).status, 200);
    const ownedInvoice = await apiRequest(invoicePath, { device: authDevice, token: signed.payload.token });
    assert.equal(ownedInvoice.status, 200, JSON.stringify(ownedInvoice.payload));
    assert.ok(ownedInvoice.payload.invoice.verification.qrCodeDataUri.startsWith("data:image/svg+xml;base64,"));
    const adminQrRoute = `/admin/invoices/${ownedInvoice.payload.invoice.id}/verification`;
    const adminInvoiceQr = await apiRequest(adminQrRoute, { device, token: admin.payload.token });
    assert.equal(adminInvoiceQr.status, 200);
    assert.deepEqual(adminInvoiceQr.payload.verification, ownedInvoice.payload.invoice.verification);
    assert.equal((await apiRequest(adminQrRoute, { device: authDevice, token: signed.payload.token })).status, 403);
    const invalidPaymentAccount = await apiRequest("/admin/payments/accounts", {
      device, token: admin.payload.token,
      body: { label: "Example account", accountTitle: "Example", accountNumber: "https://example.test" },
    });
    assert.equal(invalidPaymentAccount.status, 400);
    const verifyUrl = new URL(ownedInvoice.payload.invoice.verification.verificationUrl);
    assert.equal(verifyUrl.origin, "https://isolated-invoice.example.test");
    const fixtureCustomer = { token: registration.token, device: "isolated-registration-client" };
    assert.equal((await apiRequest(bookingPath, fixtureCustomer)).status, 403);
    assert.equal((await apiRequest(invoicePath, fixtureCustomer)).status, 403);
    const { rows: invoices } = await database.query(
      "SELECT total_amount, discount_amount, commission_amount, commission_discount_amount FROM invoices WHERE booking_id = 'incentive-billing-job'",
    );
    assert.deepEqual(invoices, [{ total_amount: 400, discount_amount: 100, commission_amount: 45, commission_discount_amount: 5 }]);
    const { rows: [account] } = await database.query("SELECT pending_commission FROM users WHERE id = $1", [billedProvider]);
    assert.equal(account.pending_commission, 45);
    const { rows: notices } = await database.query(
      "SELECT payload->>'kind' AS kind, payload->>'userId' AS recipient FROM background_jobs WHERE name = 'billing.discount-applied' AND payload->>'bookingId' = 'incentive-billing-job' ORDER BY kind",
    );
    assert.deepEqual(notices, [
      { kind: "commission", recipient: billedProvider }, { kind: "customer", recipient: billedCustomer },
    ]);
    const { rows: [beforeReceipt] } = await database.query(
      "SELECT amount, status FROM booking_promo_reimbursements WHERE booking_id = 'incentive-billing-job'",
    );
    assert.deepEqual(beforeReceipt, { amount: 100, status: "awaiting_receipt" });
    const reimbursement = "/admin/promo-reimbursements/incentive-billing-job/record";
    const record = () => apiRequest(reimbursement, {
      token: admin.payload.token, device, body: { paymentReference: "isolated-transfer-reference" },
    });
    assert.equal((await record()).status, 409);
    const received = await apiRequest("/bookings/incentive-billing-job/mark-received", {
      device: authDevice, token: signed.payload.token, body: {},
    });
    assert.equal(received.status, 200);
    const recorded = await Promise.all([record(), record()]);
    assert.equal(recorded.filter(item => item.status === 200 && item.payload.duplicate === false).length, 1);
    assert.equal(recorded.filter(item => item.status === 200 && item.payload.duplicate === true).length, 1);
    const { rows: ledger } = await database.query(
      "SELECT amount FROM finance_ledger WHERE entry_type = 'customer_promo_reimbursement' AND reference_id = 'incentive-billing-job'",
    );
    assert.deepEqual(ledger, [{ amount: 100 }]);
    const credits = await apiRequest("/payments/promo-reimbursements", { device: authDevice, token: signed.payload.token });
    assert.deepEqual(credits.payload.promoReimbursements, { settled: 100 });

  });

  await t.test("dashboard figures match destination filters and include completed visit charges", async () => {
    const device = "isolated-admin-device";
    const admin = await apiRequest("/auth/admin-login", {
      device, body: { identifier: "03000000007", password: fixturePassword },
    });
    assert.equal(admin.status, 200);
    const options = { device, token: admin.payload.token };
    const get = async (path) => {
      const result = await apiRequest(path, options);
      assert.equal(result.status, 200, JSON.stringify({ path, result: result.payload }));
      return result.payload;
    };

    await database.query("UPDATE bookings SET visit_charge = 125 WHERE id = 'incentive-history-1'");
    const { rows: [totals] } = await database.query(
      "SELECT coalesce(sum(price), 0)::int AS labor, coalesce(sum(visit_charge), 0)::int AS visits FROM bookings WHERE status = 'completed'",
    );
    assert.ok(totals.visits >= 125);

    const { dashboard } = await get("/admin/dashboard");
    assert.equal(dashboard.completedJobValue, totals.labor + totals.visits);
    const [finance, bookings, available, blocked, verification, customers, complaints] = await Promise.all([
      get("/admin/finance/summary"),
      get("/admin/bookings?status=active"),
      get("/admin/providers?status=available"),
      get("/admin/providers?status=blocked"),
      get("/admin/verification/providers?status=pending"),
      get("/admin/customers"),
      get("/admin/support?status=unresolved"),
    ]);
    assert.equal(finance.totals.completedJobValue, dashboard.completedJobValue);
    assert.equal(finance.totals.pendingCommissionDues, dashboard.pendingCommission);
    assert.equal(bookings.total, dashboard.activeBookings);
    assert.equal(available.total, dashboard.onlineProviders);
    assert.equal(blocked.total, dashboard.blockedProviders);
    assert.equal(verification.total, dashboard.pendingVerification);
    assert.equal(customers.total, dashboard.customers);
    assert.equal(complaints.total, dashboard.openSupportTickets);
    const day = new Date().toISOString().slice(0, 10);
    const full = await get(`/admin/reports?from=${day}&to=${day}`);
    const trend = await get(`/admin/reports?view=trend&from=${day}&to=${day}`);
    assert.deepEqual(trend, { revenueByDay: full.revenueByDay });
  });

  await t.test("push registrations follow the active login and are cleared by logout", async () => {
    const userId = "isolated-push-customer";
    const phone = "03000000233";
    await database.query(
      "INSERT INTO users (id, name, phone, role, public_id, password) VALUES ($1, 'CI customer', $2, 'customer', 'C00043', $3)",
      [userId, phone, passwordHash],
    );
    const signIn = async (device) => {
      const signed = await apiRequest("/auth/login", {
        device, body: { identifier: phone, role: "customer", password: fixturePassword },
      });
      assert.equal(signed.status, 200, JSON.stringify(signed.payload));
      return { device, token: signed.payload.token };
    };
    const register = (session, name) => apiRequest("/auth/push-token", {
      ...session, method: "PATCH", body: { expoPushToken: `ExpoPushToken[${name}]`, platform: "android" },
    });
    const checkOwnership = async (expected) => {
      const { rows } = await database.query("SELECT token FROM push_tokens WHERE user_id = $1", [userId]);
      assert.deepEqual(rows.map(row => row.token), expected ? [expected] : []);
      const { rows: [user] } = await database.query("SELECT expo_push_token FROM users WHERE id = $1", [userId]);
      assert.equal(user.expo_push_token, expected);
    };

    const first = await signIn("isolated-push-first-device");
    assert.equal((await register(first, "isolated_first")).status, 200);
    await checkOwnership("ExpoPushToken[isolated_first]");

    const second = await signIn("isolated-push-second-device");
    await checkOwnership(null);
    assert.equal((await register(second, "isolated_second")).status, 200);
    await checkOwnership("ExpoPushToken[isolated_second]");

    const [registered, logout] = await Promise.all([
      register(second, "isolated_second"),
      apiRequest("/auth/logout", { ...second, method: "POST" }),
    ]);
    assert.ok([200, 401].includes(registered.status));
    assert.equal(logout.status, 200);
    await checkOwnership(null);

    const third = await signIn("isolated-push-third-device");
    assert.equal((await register(third, "isolated_third")).status, 200);
    const invalidProfile = await apiRequest("/auth/me", { ...third, method: "PATCH", body: { bio: ["not text"] } });
    assert.equal(invalidProfile.status, 400);
    const badSupport = await apiRequest("/support", {
      ...third, body: { subject: "Support", message: "A legitimate description with enough detail.", mediaUrls: {} },
    });
    assert.equal(badSupport.status, 400);
    const badUpload = await apiRequest("/storage/uploads/request-url", {
      ...third, body: { name: "photo.jpg", contentType: "image/jpeg", size: 12.5 },
    });
    assert.equal(badUpload.status, 400);
    const savedProfile = await apiRequest("/auth/me", { ...third, method: "PATCH", body: { bio: "گھر کی مرمت\nRepair & cleaning" } });
    assert.equal(savedProfile.status, 200);
    assert.equal(savedProfile.payload.user.bio, "گھر کی مرمت\nRepair & cleaning");

    assert.equal((await apiRequest("/auth/logout-all", { ...third, method: "POST" })).status, 200);
    await checkOwnership(null);
  });

  await t.test("an enrolled admin needs a fresh authenticator code before receiving a session", async () => {
    const phone = "03000000237";
    const device = "isolated-mfa-admin-device";
    await database.query(
      "INSERT INTO users (id, name, phone, role, admin_role, public_id, password) VALUES ('isolated-mfa-admin', 'CI MFA admin', $1, 'admin', 'super_admin', 'A00237', $2)",
      [phone, passwordHash],
    );
    const adminSignIn = (mfaCode) => apiRequest("/auth/admin-login", {
      device, body: { identifier: phone, password: fixturePassword, mfaCode },
    });
    const prompt = await adminSignIn();
    assert.equal(prompt.status, 403);
    assert.equal(prompt.payload.code, "ADMIN_MFA_REQUIRED");
    assert.equal(prompt.payload.token, undefined);
    assert.equal(prompt.payload.refreshToken, undefined);
    const { rows: before } = await database.query("SELECT id FROM auth_sessions WHERE user_id = 'isolated-mfa-admin'");
    assert.equal(before.length, 0);
    assert.equal((await adminSignIn("invalid")).status, 401);

    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
    const digest = createHmac("sha1", "12345678901234567890").update(counter).digest();
    const offset = digest[digest.length - 1] & 15;
    const code = ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
    const attempts = await Promise.all([adminSignIn(code), adminSignIn(code)]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 401]);
    const { payload: session } = attempts.find(({ status }) => status === 200);
    assert.ok(session.token);
    assert.ok(session.refreshToken);
    assert.equal(Object.hasOwn(session.user, "adminTotpLastStep"), false);

    const { rows: [verified] } = await database.query("SELECT admin_mfa_verified_at FROM auth_sessions WHERE user_id = 'isolated-mfa-admin'");
    assert.ok(verified.admin_mfa_verified_at);
    const access = () => apiRequest("/auth/me", { device, token: session.token });
    const refresh = () => apiRequest("/auth/refresh", { device, body: { refreshToken: session.refreshToken } });
    assert.equal((await access()).status, 200);
    const rotated = await refresh();
    assert.equal(rotated.status, 200);

    await database.query("UPDATE auth_sessions SET admin_mfa_verified_at = NULL WHERE user_id = 'isolated-mfa-admin'");
    assert.equal((await access()).status, 401);
    assert.equal((await apiRequest("/auth/refresh", { device, body: { refreshToken: rotated.payload.refreshToken } })).status, 401);
  });

  await t.test("reset OTPs expire and stop at their limit, and a completed reset revokes sessions", async () => {
    const userId = "isolated-reset-customer";
    const phone = "03000000238";
    const device = "isolated-reset-customer-device";
    await database.query(
      "INSERT INTO users (id, name, phone, role, public_id, password) VALUES ($1, 'CI reset customer', $2, 'customer', 'C00238', $3)",
      [userId, phone, passwordHash],
    );
    const login = (password) => apiRequest("/auth/login", { device, body: { identifier: phone, role: "customer", password } });
    const original = await login(fixturePassword);
    assert.equal(original.status, 200);
    const { token, refreshToken } = original.payload;
    assert.equal((await apiRequest("/auth/push-token", {
      token, device, method: "PATCH", body: { expoPushToken: "ExpoPushToken[isolated_reset]", platform: "android" },
    })).status, 200);

    const send = async () => {
      deliveredMessage = undefined;
      const [status, response] = await request("forgot-password/send-otp", { phone, role: "customer" });
      assert.equal(status, 200);
      assert.equal(response.expiresInSeconds, 120);
      assert.equal(deliveredMessage?.number, "923000000238");
      const code = deliveredMessage?.text.match(/\b[0-9]{4}\b/)?.[0];
      assert.ok(code);
      return { challengeToken: response.challengeToken, code };
    };
    const ageOtp = () => database.query(
      "UPDATE otps SET created_at = (now() AT TIME ZONE 'UTC') - interval '2 minutes' WHERE phone = $1 AND purpose = 'password_reset'",
      [phone],
    );
    const verify = (body) => request("forgot-password/verify-otp", body);

    const expired = await send();
    await database.query("UPDATE otps SET expires_at = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE phone = $1", [phone]);
    const [expiredStatus, expiredResponse] = await verify(expired);
    assert.equal(expiredStatus, 400);
    assert.equal(expiredResponse.code, "OTP_INVALID");
    assert.equal((await database.query("SELECT invalidated_reason FROM otps WHERE phone = $1 ORDER BY created_at DESC LIMIT 1", [phone])).rows[0].invalidated_reason, "expired");

    await ageOtp();
    const limited = await send();
    const wrongCode = limited.code === "1234" ? "1235" : "1234";
    for (const expected of [400, 400, 400]) {
      assert.equal((await verify({ ...limited, code: wrongCode }))[0], expected);
    }
    const [limitedStatus, limitedResponse] = await verify(limited);
    assert.equal(limitedStatus, 400);
    assert.equal(limitedResponse.code, "OTP_INVALID");
    assert.equal((await database.query("SELECT invalidated_reason FROM otps WHERE phone = $1 ORDER BY created_at DESC LIMIT 1", [phone])).rows[0].invalidated_reason, "attempt_limit");

    await ageOtp();
    const [verifiedStatus, verified] = await verify(await send());
    assert.equal(verifiedStatus, 200);
    assert.ok(verified.resetToken);
    const newPassword = "isolated-reset-next-password";
    const resetBody = { resetToken: verified.resetToken, newPassword };
    assert.equal((await request("forgot-password/reset", resetBody))[0], 200);
    assert.equal((await apiRequest("/auth/me", { token, device })).status, 401);
    assert.equal((await apiRequest("/auth/refresh", { device, body: { refreshToken } })).status, 401);
    assert.equal((await request("forgot-password/reset", resetBody))[0], 400);
    assert.equal((await login(fixturePassword)).status, 401);
    assert.equal((await login(newPassword)).status, 200);
    const { rows: [revoked] } = await database.query(
      "SELECT count(*)::int AS push_tokens FROM push_tokens WHERE user_id = $1",
      [userId],
    );
    assert.equal(revoked.push_tokens, 0);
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
