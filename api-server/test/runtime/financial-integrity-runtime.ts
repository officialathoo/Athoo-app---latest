import assert from "node:assert/strict";
import { after, test } from "node:test";
import { db, pool } from "@workspace/db";
import { usersTable, paymentAccountsTable, auditLogTable, subscriptionPlansTable, userSubscriptionsTable, financeLedgerTable, uploadSecurityRecordsTable } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import { createPaymentAccount, removePaymentAccount, updatePaymentAccount, PaymentAccountError } from "../../src/lib/paymentAccountMutations";
import { createSubscriptionRequest, approveSubscriptionRequest, scheduleSubscriptionCancellation } from "../../src/lib/subscriptionRequests";
import { parseSubscriptionRequest, SubscriptionRequestError } from "../../src/domain/subscriptionRequest";
import { parseReconciliationWindow, reconcileFinanceLedgerRange } from "../../src/lib/financeReconciliation";
import { FinanceLedgerConflictError } from "../../src/lib/financeLedger";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());
const actor = { id: "finance-ci-admin", name: "Isolated finance admin", ip: null };
const getAccount = (id: string) => db.query.paymentAccountsTable.findFirst({ where: eq(paymentAccountsTable.id, id) });

test("concurrent payment account PATCH/DELETE preserves the last active account and audit rollback", async () => {
  assert.equal(await db.$count(paymentAccountsTable, eq(paymentAccountsTable.isActive, true)), 0);
  for (const id of ["finance-ci-a", "finance-ci-b"]) await createPaymentAccount({
    id, label: "Isolated bank", accountTitle: "Fixture", accountNumber: "0000", isActive: true,
  }, actor);
  const results = await Promise.allSettled([
    updatePaymentAccount("finance-ci-a", { isActive: false }, actor),
    removePaymentAccount("finance-ci-b", actor),
  ]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const failed = results.find(r => r.status === "rejected");
  assert.ok(failed?.reason instanceof PaymentAccountError);
  const [last] = await db.select().from(paymentAccountsTable).where(eq(paymentAccountsTable.isActive, true));
  assert.ok(last);
  assert.equal(await db.$count(paymentAccountsTable, eq(paymentAccountsTable.isActive, true)), 1);
  const burst = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => i % 2
    ? updatePaymentAccount(last.id, { isActive: false }, actor)
    : removePaymentAccount(last.id, actor)));
  assert.ok(burst.every(r => r.status === "rejected" && r.reason instanceof PaymentAccountError && r.reason.status === 409));
  await assert.rejects(updatePaymentAccount(last.id, { label: "must rollback" }, { ...actor, name: null as unknown as string }));
  assert.equal((await getAccount(last.id))?.label, "Isolated bank");
  assert.equal(await db.$count(auditLogTable, eq(auditLogTable.action, "payment_account.create")), 2);
  assert.equal(await db.$count(paymentAccountsTable, eq(paymentAccountsTable.isActive, true)), 1);
});

test("paid subscription proof, immutable retries, concurrent approval, ledger rollback and cancellation", async () => {
  const customer = "finance-ci-customer", other = "finance-ci-other";
  await db.insert(usersTable).values([
    { id: customer, name: "Fixture customer", phone: "03000000893", publicId: "CT00893", role: "customer", accountStatus: "active" },
    { id: other, name: "Fixture other", phone: "03000000894", publicId: "CT00894", role: "customer", accountStatus: "active" },
    { id: actor.id, name: actor.name, phone: "03000000895", publicId: "AD00895", role: "admin", accountStatus: "active" },
  ]);
  await db.insert(subscriptionPlansTable).values([
    { id: "finance-ci-paid", name: "Fixture paid", audience: "customer", isActive: true, priceMonthly: 500, priceYearly: 5000 },
    { id: "finance-ci-free", name: "Fixture free", audience: "both", isActive: true, priceMonthly: 0, priceYearly: 0 },
  ]);
  const proof = `/objects/uploads/private/${customer}/receipt.png`;
  await db.insert(uploadSecurityRecordsTable).values({
    objectPath: proof, ownerId: customer, scope: "private",
    quarantinePath: `/objects/uploads/quarantine/incoming/${customer}/receipt.png`,
    scanPath: `/objects/uploads/quarantine/locked/${customer}/receipt.png`,
    originalName: "receipt.png", declaredContentType: "image/png", detectedContentType: "image/png",
    declaredSize: 20, actualSize: 20, sha256: "a".repeat(64), scanStatus: "clean", expiresAt: new Date(Date.now() + 60000),
  });
  const request = parseSubscriptionRequest({ planId: "finance-ci-paid", billingPeriod: "monthly", clientRequestId: "finance-ci-request", paymentReference: "TEST-REF", screenshotUrl: proof });
  await assert.rejects(createSubscriptionRequest(other, request), (error: unknown) => error instanceof SubscriptionRequestError && error.status === 400);
  await assert.rejects(createSubscriptionRequest(customer, { ...request, screenshotUrl: null }), (error: unknown) => error instanceof SubscriptionRequestError && error.status === 400);
  const submissions = await Promise.all(Array.from({ length: 20 }, () => createSubscriptionRequest(customer, request)));
  assert.equal(submissions.filter(r => !r.duplicate).length, 1);
  const subscriptionId = submissions[0].subscriptionId;
  assert.ok(submissions.every(r => r.subscriptionId === subscriptionId));
  await assert.rejects(createSubscriptionRequest(customer, { ...request, billingPeriod: "yearly" }), (error: unknown) => error instanceof SubscriptionRequestError && error.code === "IDEMPOTENCY_CONFLICT");
  const different = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => createSubscriptionRequest(customer, { ...request, clientRequestId: "other-" + i })));
  assert.ok(different.every(r => r.status === "rejected" && r.reason instanceof SubscriptionRequestError && r.reason.status === 409));
  const day = new Date().toISOString().slice(0, 10);
  const window = parseReconciliationWindow(day, day)!;
  assert.ok(window);
  assert.equal(parseReconciliationWindow("2026-02-30", day), null);
  assert.equal(parseReconciliationWindow("2000-01-01", day), null);
  const reconcile = async () => (await reconcileFinanceLedgerRange(window)).find(row => row.kind === "user_subscription");
  const ledger = () => db.select().from(financeLedgerTable).where(and(eq(financeLedgerTable.referenceType, "user_subscription"), eq(financeLedgerTable.referenceId, subscriptionId)));
  const sub = () => db.query.userSubscriptionsTable.findFirst({ where: eq(userSubscriptionsTable.id, subscriptionId) });
  // Inject an inconsistent pre-existing ledger entry in disposable PostgreSQL.
  await db.insert(financeLedgerTable).values({ id: "finance-ci-conflicting-ledger", entryType: "subscription_received", referenceType: "user_subscription", referenceId: subscriptionId, customerId: customer, amount: 999 });
  assert.equal((await reconcile())?.unexpected, 1);
  await assert.rejects(approveSubscriptionRequest(subscriptionId, actor), FinanceLedgerConflictError);
  assert.equal((await sub())?.status, "pending");
  assert.equal((await db.query.usersTable.findFirst({ where: eq(usersTable.id, customer) }))?.isPremium, false);
  assert.equal((await ledger())[0].amount, 999);
  await db.delete(financeLedgerTable).where(eq(financeLedgerTable.id, "finance-ci-conflicting-ledger"));
  // Force audit NOT NULL violation after status, premium and ledger writes.
  await assert.rejects(approveSubscriptionRequest(subscriptionId, { ...actor, name: null as unknown as string }));
  assert.equal((await sub())?.status, "pending");
  assert.equal((await ledger()).length, 0);
  assert.equal((await db.query.usersTable.findFirst({ where: eq(usersTable.id, customer) }))?.isPremium, false);
  const approvals = await Promise.allSettled(Array.from({ length: 20 }, () => approveSubscriptionRequest(subscriptionId, actor)));
  assert.equal(approvals.filter(r => r.status === "fulfilled").length, 1);
  assert.ok(approvals.filter(r => r.status === "rejected").every(r => r.reason instanceof SubscriptionRequestError && r.reason.status === 409));
  assert.equal((await sub())?.status, "active");
  assert.equal((await ledger()).length, 1);
  assert.equal((await ledger())[0].amount, 500);
  assert.deepEqual(await reconcile(), { kind: "user_subscription", examined: 1, missing: 0, unexpected: 0, mismatched: 0 });
  assert.equal(await db.$count(auditLogTable, and(eq(auditLogTable.targetId, subscriptionId), eq(auditLogTable.action, "subscription.approve"))), 1);
  const cancellations = await Promise.all(Array.from({ length: 20 }, () => scheduleSubscriptionCancellation(customer)));
  assert.equal(cancellations.filter(r => !r.duplicate).length, 1);
  assert.equal((await sub())?.status, "cancellation_scheduled");
  assert.equal((await db.query.usersTable.findFirst({ where: eq(usersTable.id, customer) }))?.isPremium, true);
  assert.equal((await ledger()).length, 1);
  // Free plan remains supported and never creates a cash movement.
  const free = await createSubscriptionRequest(other, parseSubscriptionRequest({ planId: "finance-ci-free", clientRequestId: "free" }));
  await approveSubscriptionRequest(free.subscriptionId, actor);
  assert.equal(await db.$count(financeLedgerTable, eq(financeLedgerTable.referenceId, free.subscriptionId)), 0);
});
