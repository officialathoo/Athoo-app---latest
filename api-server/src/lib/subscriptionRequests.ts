import crypto from "node:crypto";
import { db } from "@workspace/db";
import { subscriptionPlansTable, userSubscriptionsTable, usersTable, auditLogTable } from "@workspace/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { SubscriptionRequestError, type SubscriptionRequest } from "../domain/subscriptionRequest";
import { sameFinancialRequest } from "../domain/financialRequestIdentity";
import { isCleanOwnedUploadObjectPath } from "./verifiedUploads";
import { recordFinanceLedgerEntry } from "./financeLedger";
import type { FinanceAdmin } from "./paymentAccountMutations";
import { UPLOADED_IMAGE_TYPES } from "./uploadContentPolicy";

type Subscription = typeof userSubscriptionsTable.$inferSelect;

function matchingRetry(existing: Subscription, input: SubscriptionRequest) {
  if (!sameFinancialRequest(existing, input, ["planId", "billingPeriod", "paymentReference", "screenshotUrl"])) {
    throw new SubscriptionRequestError(409, "This request ID was already used for different subscription details", "IDEMPOTENCY_CONFLICT");
  }
  return { subscriptionId: existing.id, duplicate: true as const };
}

export async function createSubscriptionRequest(userId: string, input: SubscriptionRequest) {
  const retryWhere = and(eq(userSubscriptionsTable.userId, userId), eq(userSubscriptionsTable.clientRequestId, input.clientRequestId));
  // An exact retry may return its original result even after review or proof retention expiry.
  const retry = await db.query.userSubscriptionsTable.findFirst({ where: retryWhere });
  if (retry) return matchingRetry(retry, input);
  if (input.screenshotUrl && !(await isCleanOwnedUploadObjectPath(input.screenshotUrl, userId, ["private"], UPLOADED_IMAGE_TYPES))) {
    throw new SubscriptionRequestError(400, "Payment screenshot must be uploaded through your private Athoo storage and pass security scanning before use");
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
    const existing = await tx.query.userSubscriptionsTable.findFirst({ where: retryWhere });
    if (existing) return matchingRetry(existing, input);
    const [subscriber] = await tx.select({ role: usersTable.role }).from(usersTable).where(eq(usersTable.id, userId));
    if (!subscriber || !["customer", "provider"].includes(subscriber.role)) throw new SubscriptionRequestError(403, "Subscriber account is unavailable");
    const [plan] = await tx.select().from(subscriptionPlansTable).where(eq(subscriptionPlansTable.id, input.planId)).for("share");
    if (!plan?.isActive) throw new SubscriptionRequestError(404, "Plan not found");
    if (plan.audience !== "both" && plan.audience !== subscriber.role) throw new SubscriptionRequestError(403, "This plan is not available for your account type");
    const amount = (input.billingPeriod === "yearly" ? plan.priceYearly : plan.priceMonthly) ?? 0;
    if (!Number.isSafeInteger(amount) || amount < 0) throw new SubscriptionRequestError(409, "Plan price is unavailable");
    if (amount > 0 && !input.paymentReference) throw new SubscriptionRequestError(400, "Payment reference is required");
    if (amount > 0 && !input.screenshotUrl) throw new SubscriptionRequestError(400, "Payment screenshot is required");
    const pending = await tx.query.userSubscriptionsTable.findFirst({ where: and(eq(userSubscriptionsTable.userId, userId), eq(userSubscriptionsTable.status, "pending")) });
    if (pending) throw new SubscriptionRequestError(409, "You already have a pending subscription payment");
    const subscriptionId = crypto.randomUUID();
    await tx.insert(userSubscriptionsTable).values({
      id: subscriptionId, userId, planId: plan.id, billingPeriod: input.billingPeriod,
      status: "pending", amount, paymentReference: input.paymentReference, screenshotUrl: input.screenshotUrl,
      clientRequestId: input.clientRequestId,
    });
    return { subscriptionId, duplicate: false as const, planName: plan.name };
  });
}

export async function approveSubscriptionRequest(subscriptionId: string, admin: FinanceAdmin) {
  const initial = await db.query.userSubscriptionsTable.findFirst({ where: eq(userSubscriptionsTable.id, subscriptionId), columns: { userId: true } });
  if (!initial) throw new SubscriptionRequestError(404, "Subscription not found");
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${initial.userId} FOR UPDATE`);
    const [sub] = await tx.select().from(userSubscriptionsTable).where(eq(userSubscriptionsTable.id, subscriptionId)).for("update");
    if (!sub) throw new SubscriptionRequestError(404, "Subscription not found");
    if (sub.status !== "pending") throw new SubscriptionRequestError(409, "Only pending subscriptions can be approved");
    if (sub.amount > 0 && !sub.paymentReference) throw new SubscriptionRequestError(400, "Payment reference is missing");
    const [subscriber] = await tx.select({ role: usersTable.role }).from(usersTable).where(eq(usersTable.id, sub.userId));
    if (!subscriber || !["customer", "provider"].includes(subscriber.role)) throw new SubscriptionRequestError(409, "Subscriber account is unavailable");
    const [plan] = await tx.select().from(subscriptionPlansTable).where(eq(subscriptionPlansTable.id, sub.planId)).for("share");
    if (!plan?.isActive) throw new SubscriptionRequestError(409, "This plan is no longer active");
    if (plan.audience !== "both" && plan.audience !== subscriber.role) throw new SubscriptionRequestError(409, "Plan audience no longer matches the subscriber");
    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + (sub.billingPeriod === "yearly" ? 365 : 30) * 86400000);
    await tx.update(userSubscriptionsTable).set({ status: "expired", updatedAt: startedAt })
      .where(and(eq(userSubscriptionsTable.userId, sub.userId), eq(userSubscriptionsTable.status, "active")));
    await tx.update(userSubscriptionsTable).set({ status: "cancelled", updatedAt: startedAt })
      .where(and(eq(userSubscriptionsTable.userId, sub.userId), eq(userSubscriptionsTable.status, "cancellation_scheduled")));
    const [activated] = await tx.update(userSubscriptionsTable).set({
      status: "active", startedAt, expiresAt, reviewedBy: admin.id, reviewedAt: startedAt, updatedAt: startedAt,
    }).where(and(eq(userSubscriptionsTable.id, sub.id), eq(userSubscriptionsTable.status, "pending"))).returning();
    if (!activated) throw new SubscriptionRequestError(409, "Subscription was already processed");
    await tx.update(usersTable).set({
      isPremium: true, premiumPlanId: sub.planId, premiumExpiresAt: expiresAt, premiumReminderSentAt: null, updatedAt: startedAt,
    }).where(eq(usersTable.id, sub.userId));
    if (sub.amount > 0) await recordFinanceLedgerEntry(tx, {
      id: crypto.randomUUID(), entryType: "subscription_received", referenceType: "user_subscription",
      referenceId: sub.id, customerId: subscriber.role === "customer" ? sub.userId : null,
      providerId: subscriber.role === "provider" ? sub.userId : null, amount: sub.amount,
      paymentReference: sub.paymentReference, note: `${plan.name} (${sub.billingPeriod})`, createdBy: admin.id, occurredAt: startedAt,
    });
    await tx.insert(auditLogTable).values({
      id: crypto.randomUUID(), adminId: admin.id, adminName: admin.name, action: "subscription.approve", target: "subscription",
      targetId: sub.id, details: { userId: sub.userId, planId: sub.planId, amount: sub.amount }, ip: admin.ip,
    });
    return { sub: activated, planName: plan.name };
  });
}

export async function scheduleSubscriptionCancellation(userId: string) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
    const alreadyScheduled = await tx.query.userSubscriptionsTable.findFirst({
      where: and(eq(userSubscriptionsTable.userId, userId), eq(userSubscriptionsTable.status, "cancellation_scheduled")),
    });
    if (alreadyScheduled) return { scheduled: alreadyScheduled, duplicate: true };
    const [scheduled] = await tx.update(userSubscriptionsTable).set({ status: "cancellation_scheduled", updatedAt: new Date() })
      .where(and(eq(userSubscriptionsTable.userId, userId), eq(userSubscriptionsTable.status, "active"))).returning();
    return { scheduled, duplicate: false };
  });
}
