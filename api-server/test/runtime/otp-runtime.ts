import assert from "node:assert/strict";
import { after, test } from "node:test";
import { db, pool } from "@workspace/db";
import { bookingsTable, broadcastRequestsTable, commissionPaymentsTable, promotionsTable, providerDocumentsTable, supportTicketsTable, usersTable, type UploadSecurityRecord } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { canReadStoredUploadObject } from "../../src/lib/storageObjectAuthorization";
import { isUploadReadyForServing } from "../../src/lib/verifiedUploads";
import { getProviderActiveWorkBlock, lockActiveWorkSubjects } from "../../src/lib/businessRules";
import { withBookingSweepLock } from "../../src/lib/bookingSweepLock";
import { sweepCommissionDeadlines } from "../../src/lib/commissionDeadline";
import { COMMISSION_LIMIT_REASON, COMMISSION_OVERDUE_REASON } from "../../src/domain/commissionDeadline";
import { claimExpiredNegotiations } from "../../src/lib/negotiationExpiry";
import { createSession, SessionCredentialsChangedError } from "../../src/lib/session";
import { commitPasswordReset } from "../../src/lib/passwordReset";
import { reserveAuthenticationOtp } from "../../src/lib/otpReservation";
import { deliverAuthenticationOtp } from "../../src/lib/otpDelivery";
import { sweepCommissionLimits } from "../../src/lib/commissionLimits";
import { claimBroadcastPromo, hasPromoBookingRedemption, prepareBroadcastPromo, releaseBookingPromotion } from "../../src/lib/promotionEligibility";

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

  await pool.query("UPDATE otps SET created_at = (now() AT TIME ZONE 'UTC') - interval '1 minute' WHERE id = $1", [winner.id]);
  await assert.rejects(reserveAuthenticationOtp({ ...reservation, id: winner.id, role: "customer" }));

  const beforeReplacement = await pool.query("SELECT used FROM otps WHERE id = $1", [winner.id]);
  assert.equal(beforeReplacement.rows[0].used, false);
  const replacement = await reserveAuthenticationOtp({ ...reservation, id: "replacement", role: "customer" });
  assert.ok(replacement.ok);

  const { rows } = await pool.query(
    "SELECT id, used, invalidated_reason FROM otps WHERE phone = $1",
    [reservation.phone],
  );
  const byId = Object.fromEntries(rows.map(({ id, ...row }) => [id, row]));
  assert.deepEqual(byId, {
    [winner.id]: { used: true, invalidated_reason: "replaced_by_new_code" },
    replacement: { used: false, invalidated_reason: null },
    reset: { used: false, invalidated_reason: null },
  });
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


test("a verified reset grant changes the password once and revokes sessions atomically", async () => {
  const userId = "reset-user";
  const phone = "03000000001";
  const otpId = "verified-reset";
  await pool.query(
    "INSERT INTO users (id, name, phone, role, password, biometric_enabled, public_id) VALUES ($1, $2, $3, 'customer', 'old-hash', true, 'C00001')",
    [userId, "CI user", phone],
  );
  await pool.query(
    "INSERT INTO otps (id, phone, code, purpose, role, expires_at, used, invalidated_reason) VALUES ($1, $2, $3, 'password_reset', 'customer', now(), true, 'verified')",
    [otpId, phone, "a".repeat(64)],
  );
  await pool.query(
    "INSERT INTO auth_sessions (id, user_id, refresh_token_hash, expires_at) VALUES ('reset-session', $1, 'ci-refresh-hash', now() + interval '1 day')",
    [userId],
  );

  await pool.query(
    "INSERT INTO otps (id, phone, code, purpose, role, expires_at, used, invalidated_reason) VALUES ('another-verified-reset', $1, $2, 'password_reset', 'customer', now(), true, 'verified')",
    [phone, "b".repeat(64)],
  );

  const grant = { otpId, phone, userId, role: "customer", passwordHash: "new-hash" };
  await assert.rejects(commitPasswordReset({ ...grant, userId: "missing-user" }));
  const attempts = await Promise.all([commitPasswordReset(grant), commitPasswordReset(grant)]);
  assert.deepEqual(attempts.sort(), [false, true]);
  assert.equal(await commitPasswordReset({ ...grant, otpId: "another-verified-reset" }), false);
  const { rows: [user] } = await pool.query("SELECT password, biometric_enabled FROM users WHERE id = $1", [userId]);
  assert.deepEqual(user, { password: "new-hash", biometric_enabled: false });
  await assert.rejects(
    createSession({ id: userId, role: "customer" }, {}, undefined, { passwordHash: "old-hash" }),
    SessionCredentialsChangedError,
  );
  const { rows: [session] } = await pool.query("SELECT revoked_at, revoke_reason FROM auth_sessions WHERE user_id = $1", [userId]);
  assert.ok(session.revoked_at);
  assert.equal(session.revoke_reason, "password_reset");
});


test("concurrent sweeps claim expired negotiations in bounded batches", async () => {
  await pool.query(
    `INSERT INTO users (id, name, phone, role, public_id) VALUES
       ('customer', 'CI negotiation customer', '03000000002', 'customer', 'C00002'),
       ('provider', 'CI negotiation provider', '03000000003', 'provider', 'P00001')`,
  );
  await pool.query(
    `INSERT INTO negotiations (id, customer_id, customer_name, provider_id, provider_name, service, customer_offer, status, expires_at)
     SELECT 'expired-' || item, 'customer', 'CI customer', 'provider', 'CI provider', 'test service', 100,
       'customer_offer', (now() AT TIME ZONE 'UTC') - interval '1 hour'
     FROM generate_series(1, 102) AS item`,
  );
  await pool.query(
    `INSERT INTO negotiations (id, customer_id, customer_name, provider_id, provider_name, service, customer_offer, status, expires_at)
     VALUES ('accepted', 'customer', 'CI customer', 'provider', 'CI provider', 'test service', 100, 'accepted', (now() AT TIME ZONE 'UTC') - interval '1 hour'),
            ('unexpired', 'customer', 'CI customer', 'provider', 'CI provider', 'test service', 100, 'provider_counter', (now() AT TIME ZONE 'UTC') + interval '1 hour')`,
  );

  const claims = await Promise.all([claimExpiredNegotiations(), claimExpiredNegotiations()]);
  assert.ok(claims.every((batch) => batch.length <= 100));
  const ids = claims.flat().map(({ id }) => id);
  assert.equal(ids.length, 102);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(await claimExpiredNegotiations(), []);
  const { rows } = await pool.query("SELECT id, status FROM negotiations WHERE id IN ('accepted', 'unexpired') ORDER BY id");
  assert.deepEqual(rows, [
    { id: "accepted", status: "accepted" },
    { id: "unexpired", status: "provider_counter" },
  ]);
});


test("the booking sweep lock excludes other sessions and releases on failure", async () => {
  const lockKey = 842_026_071;
  await assert.rejects(withBookingSweepLock(async () => {
    const { rows } = await pool.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired", [lockKey]);
    assert.equal(rows[0].acquired, false);
    throw new Error("simulated sweep failure");
  }), /simulated sweep failure/);
  assert.equal(await withBookingSweepLock(async () => {}), true);
});


test("audit staging delivers OTP only through Evolution to its configured test number", async (t) => {
  const keys = ["DEPLOYMENT_ENVIRONMENT", "OTP_TEST_RECIPIENT", "EVOLUTION_API_BASE_URL", "EVOLUTION_API_KEY", "EVOLUTION_INSTANCE"] as const;
  const previous = keys.map((key) => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    const value = previous[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }));

  Object.assign(process.env, {
    DEPLOYMENT_ENVIRONMENT: "audit-staging",
    EVOLUTION_API_BASE_URL: "https://evolution.test",
    EVOLUTION_API_KEY: "ci-evolution-key",
    EVOLUTION_INSTANCE: "AthooAudit",
  });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  const details = {
    otpId: "staging-delivery-test",
    phone: "03000000010",
    code: "123456",
    purpose: "registration",
    role: "customer",
    expiresMinutes: 10,
    deliveryChannels: ["evolution_whatsapp"],
  } as const;
  const request = { ...details, deliveryChannels: [...details.deliveryChannels] };
  delete process.env.OTP_TEST_RECIPIENT;
  assert.equal((await deliverAuthenticationOtp(request)).delivered, false);
  process.env.OTP_TEST_RECIPIENT = "+923000000011";
  assert.equal((await deliverAuthenticationOtp(request)).delivered, false);
  assert.equal(fetchMock.mock.callCount(), 0);
  process.env.OTP_TEST_RECIPIENT = "+923000000010";
  assert.deepEqual((await deliverAuthenticationOtp(request)).deliveredChannels, ["evolution_whatsapp"]);
  assert.equal(fetchMock.mock.callCount(), 1);
});


test("commission age survives partial payment and concurrent sweeps queue each deadline once", async () => {
  const userId = "commission-deadline-provider";
  const sessionId = "commission-deadline-session";
  const cycle = "2026-12-01T00:00:00.000Z";
  await pool.query(
    `INSERT INTO users (id, name, phone, role, public_id, pending_commission, commission_outstanding_since)
     VALUES ($1, 'CI commission provider', '03000000005', 'provider', 'P00002', 500, $2::timestamp)`,
    [userId, cycle],
  );
  await pool.query(
    `INSERT INTO auth_sessions (id, user_id, refresh_token_hash, expires_at)
     VALUES ($1, $2, 'ci-commission-refresh-hash', now() + interval '1 day')`,
    [sessionId, userId],
  );

  async function runAt(date: string) {
    await Promise.all([sweepCommissionDeadlines(new Date(date)), sweepCommissionDeadlines(new Date(date))]);
  }
  async function stages() {
    const { rows } = await pool.query<{ stage: number }>(
      `SELECT (payload->>'stage')::int AS stage FROM background_jobs
       WHERE name = 'commission.deadline-notice' AND payload->>'providerId' = $1 ORDER BY stage`,
      [userId],
    );
    return rows.map(({ stage }) => stage);
  }

  await runAt("2026-12-07T23:59:59.999Z");
  assert.deepEqual(await stages(), []);
  await runAt("2026-12-08T00:00:00.000Z");
  assert.deepEqual(await stages(), [7]);
  await pool.query("UPDATE users SET pending_commission = 250 WHERE id = $1", [userId]);
  await runAt("2026-12-11T00:00:00.000Z");
  assert.deepEqual(await stages(), [7, 10]);
  await runAt("2026-12-16T00:00:00.000Z");
  assert.deepEqual(await stages(), [7, 10, 15]);
  const { rows: [provider] } = await pool.query(
    "SELECT is_blocked, is_available, blocked_reason, commission_reminder_stage FROM users WHERE id = $1",
    [userId],
  );
  assert.deepEqual(provider, {
    is_blocked: true, is_available: false, blocked_reason: COMMISSION_OVERDUE_REASON, commission_reminder_stage: 15,
  });
  const { rows: [session] } = await pool.query("SELECT revoke_reason FROM auth_sessions WHERE id = $1", [sessionId]);
  assert.equal(session.revoke_reason, "commission_overdue");
  await pool.query("UPDATE users SET pending_commission = 0 WHERE id = $1", [userId]);
  const { rows: [cleared] } = await pool.query(
    "SELECT commission_outstanding_since, commission_reminder_stage FROM users WHERE id = $1",
    [userId],
  );
  assert.deepEqual(cleared, { commission_outstanding_since: null, commission_reminder_stage: 0 });
});

test("competing confirmations serialize per provider while unrelated time slots stay available", async () => {
  const bookingDate = "2027-01-04";
  const providerId = "window-provider";
  const firstCustomer = "window-customer";
  const secondCustomer = "window-customer-2";
  await db.insert(usersTable).values([
    { id: providerId, name: "Window Provider", phone: "03000000201", role: "provider", publicId: "PW00201", isAvailable: true },
    { id: firstCustomer, name: "Window Customer", phone: "03000000202", role: "customer", publicId: "CW00202" },
    { id: secondCustomer, name: "Window Customer 2", phone: "03000000203", role: "customer", publicId: "CW00203" },
  ]);
  await db.insert(bookingsTable).values([firstCustomer, secondCustomer, firstCustomer].map((customerId, index) => ({
    id: `window-booking-${index}`,
    providerId, providerName: "Window Provider", providerPhone: "03000000201",
    customerId, customerName: "Window Customer", customerPhone: "03000000202",
    service: "Cleaning", address: "Test address",
    scheduledDate: bookingDate, scheduledTime: index === 2 ? "3:45 PM" : "5:00 PM", status: "pending",
  })));

  async function confirm(id: string, scheduledTime: string): Promise<boolean> {
    return db.transaction(async tx => {
      await lockActiveWorkSubjects(tx, providerId);
      const conflict = await getProviderActiveWorkBlock(providerId, {
        excludeBookingId: id, slot: { scheduledDate: bookingDate, scheduledTime },
      }, tx);
      if (conflict.blocked) return false;
      await tx.update(bookingsTable).set({ status: "accepted" }).where(eq(bookingsTable.id, id));
      return true;
    });
  }

  const overlap = await Promise.all([confirm("window-booking-0", "5:00 PM"), confirm("window-booking-1", "5:00 PM")]);
  assert.equal(overlap.filter(Boolean).length, 1);
  assert.equal(await confirm("window-booking-2", "3:45 PM"), true);
  assert.equal((await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) }))?.isAvailable, true);
  assert.equal((await getProviderActiveWorkBlock(providerId, {
    slot: { scheduledDate: bookingDate, scheduledTime: "6:30 PM" },
  })).code, "OUTSIDE_WORKING_HOURS");
});

test("commission threshold notices are durable and the limit does not interrupt active work", async () => {
  const providerId = "window-provider";
  await db.update(usersTable).set({ pendingCommission: 1200, commissionLimit: 1000, commissionThresholdMask: 0 })
    .where(eq(usersTable.id, providerId));
  await db.update(bookingsTable).set({ status: "in_progress", jobStartedAt: new Date() })
    .where(eq(bookingsTable.id, "window-booking-2"));
  await sweepCommissionLimits();
  await sweepCommissionLimits();
  const before = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
  assert.equal(before?.isBlocked, false);
  assert.equal(before?.commissionThresholdMask, 15);
  const { rows } = await pool.query(
    "SELECT (payload->>'threshold')::int AS threshold FROM background_jobs WHERE name = 'commission.limit-notice' AND payload->>'userId' = $1 ORDER BY threshold",
    [providerId],
  );
  assert.deepEqual(rows.map(row => row.threshold), [50, 75, 90, 100]);
  await db.update(bookingsTable).set({ status: "completed" }).where(eq(bookingsTable.id, "window-booking-2"));
  await sweepCommissionLimits();
  const after = await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) });
  assert.equal(after?.isBlocked, true);
  assert.equal(after?.blockedReason, COMMISSION_LIMIT_REASON);
  await db.update(usersTable).set({ pendingCommission: 100 }).where(eq(usersTable.id, providerId));
  await sweepCommissionLimits();
  assert.equal((await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) }))?.isBlocked, true);
  await db.update(usersTable).set({ pendingCommission: 0 }).where(eq(usersTable.id, providerId));
  await sweepCommissionLimits();
  assert.equal((await db.query.usersTable.findFirst({ where: eq(usersTable.id, providerId) }))?.isBlocked, false);
});

test("booking promotion redemption releases inventory exactly once on cancellation", async () => {
  await db.insert(promotionsTable).values({
    id: "window-promotion", code: "WINDOW-PROMO", createdBy: "window-provider",
    discountValue: 15, maxUses: 1, usedCount: 1, audience: "customer", oneUsePerUser: true,
  });
  await db.update(bookingsTable).set({ status: "cancelled", promotionId: "window-promotion", promoUsageReservedAt: new Date() })
    .where(eq(bookingsTable.id, "window-booking-0"));
  assert.equal(await hasPromoBookingRedemption(db, "window-promotion", "window-customer"), true);
  const release = () => db.transaction(tx => releaseBookingPromotion(tx, "window-booking-0", new Date()));
  await Promise.all([release(), release()]);
  assert.equal(await hasPromoBookingRedemption(db, "window-promotion", "window-customer"), false);
  assert.equal((await db.query.promotionsTable.findFirst({ where: eq(promotionsTable.id, "window-promotion") }))?.usedCount, 0);
});

test("broadcast promo conversion reserves the last slot exactly once and preserves capped terms", async () => {
  const ids = ["promo-broadcast-one", "promo-broadcast-two"];
  const customerIds = ["window-customer", "window-customer-2"];
  await db.insert(promotionsTable).values({
    id: "broadcast-cap", code: "BROADCAST-CAP", createdBy: "window-provider", discountType: "percentage",
    discountValue: 10, minBookingValue: 500, maxDiscountAmount: 80, maxUses: 1, usedCount: 0, oneUsePerUser: true,
  });
  await db.insert(broadcastRequestsTable).values(ids.map((id, index) => ({
    id, customerId: customerIds[index], customerName: "CI customer", service: "cleaning", serviceLabel: "Cleaning",
    address: "CI address", scheduledDate: "2027-01-04", scheduledTime: "5:00 PM", expiresAt: new Date(Date.now() + 60_000),
  })));
  for (const [index, id] of ids.entries()) {
    await db.transaction(tx => prepareBroadcastPromo(tx, id, customerIds[index], "BROADCAST-CAP"));
  }
  const attempts = await Promise.allSettled(ids.map((id, index) => db.transaction(tx => claimBroadcastPromo(tx, id, customerIds[index]))));
  const successful = attempts.filter(attempt => attempt.status === "fulfilled");
  assert.equal(successful.length, 1);
  assert.equal(successful[0].value?.promoMinBookingValue, 500);
  assert.equal(successful[0].value?.promoMaxDiscountAmount, 80);
  assert.equal((await db.query.promotionsTable.findFirst({ where: eq(promotionsTable.id, "broadcast-cap") }))?.usedCount, 1);
});

test("private uploads follow verified ownership and the admin permission of the referencing workflow", async () => {
  const owner = "audit-file-provider";
  const document = `/objects/uploads/private/${owner}/document.png`;
  const receipt = `/objects/uploads/private/${owner}/receipt.png`;
  const attachment = `/objects/uploads/private/${owner}/ticket.png`;
  const orphan = `/objects/uploads/private/${owner}/unattached.png`;
  const admin = (adminRole: string) => ({ userId: "audit-file-admin", role: "admin", adminRole });
  const record = (objectPath: string) => ({
    objectPath, ownerId: owner, scope: "private", scanStatus: "clean", sha256: "a".repeat(64), detectedContentType: "image/png",
  } as UploadSecurityRecord);
  await db.insert(usersTable).values({ id: owner, name: "CI file owner", phone: "03000000235", role: "provider", publicId: "PA00235" });
  await db.insert(providerDocumentsTable).values({ id: "audit-file-doc", providerId: owner, type: "cnic_front", url: document });
  await db.insert(commissionPaymentsTable).values({ id: "audit-file-receipt", providerId: owner, amount: 100, screenshotUrl: receipt, status: "rejected" });
  await db.insert(supportTicketsTable).values({
    id: "audit-file-ticket", userId: owner, userName: "CI file owner", userPhone: "03000000235",
    userRole: "provider", subject: "CI fixture", message: "Private attachment fixture.", mediaUrls: [attachment], status: "closed",
  });

  const read = (objectPath: string, reader: Parameters<typeof canReadStoredUploadObject>[1]) =>
    canReadStoredUploadObject(objectPath, reader, record(objectPath));
  assert.equal(await read(document, admin("ops")), true);
  assert.equal(await read(document, admin("finance")), false);
  assert.equal(await read(document, admin("support")), false);
  assert.equal(await read(receipt, admin("finance")), true);
  assert.equal(await read(receipt, admin("ops")), false);
  assert.equal(await read(attachment, admin("support")), true);
  assert.equal(await read(attachment, admin("finance")), false);
  assert.equal(await read(orphan, admin("ops")), false);
  assert.equal(await read(orphan, admin("super_admin")), true);
  assert.equal(await read(document, { userId: owner, role: "provider" }), true);
  assert.equal(await read(document, { userId: "audit-unrelated-customer", role: "customer" }), false);
  assert.equal(await read(document, { ...admin("support"), adminPermissions: ["verification.read"] }), true);
  assert.equal(await canReadStoredUploadObject(document, admin("super_admin"), { ...record(document), scanStatus: "pending" }), false);
  assert.equal(await isUploadReadyForServing("unclassified/old-record.pdf"), false);
});
