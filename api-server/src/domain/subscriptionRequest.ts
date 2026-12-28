import { parsePlainText } from "../lib/contentSecurity.ts";
import { normalizeStoredObjectPath } from "../lib/storageSecurity.ts";

export class SubscriptionRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) { super(message); this.status = status; this.code = code; }
}

export type SubscriptionRequest = {
  planId: string;
  billingPeriod: "monthly" | "yearly";
  paymentReference: string | null;
  screenshotUrl: string | null;
  clientRequestId: string;
};

const allowed = new Set(["planId", "billingPeriod", "paymentReference", "screenshotUrl", "clientRequestId", "accountId"]);

export function parseSubscriptionRequest(value: unknown): SubscriptionRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SubscriptionRequestError(400, "Invalid subscription request");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !allowed.has(key))) throw new SubscriptionRequestError(400, "Invalid subscription request field");
  const planId = parsePlainText(input.planId, { min: 1, max: 120 });
  const clientRequestId = parsePlainText(input.clientRequestId, { min: 1, max: 100 });
  if (!clientRequestId) throw new SubscriptionRequestError(400, "clientRequestId is required");
  if (!planId) throw new SubscriptionRequestError(400, "Plan is required");
  // Older clients omitted billingPeriod, so monthly remains the default.
  const billingPeriod = input.billingPeriod ?? "monthly";
  if (billingPeriod !== "monthly" && billingPeriod !== "yearly") throw new SubscriptionRequestError(400, "Invalid billing period");
  const reference = parsePlainText(input.paymentReference ?? "", { max: 120 });
  const rawScreenshot = parsePlainText(input.screenshotUrl ?? "", { max: 1024 });
  if (reference === null || rawScreenshot === null) throw new SubscriptionRequestError(400, "Invalid payment reference or screenshot");
  const screenshotUrl = normalizeStoredObjectPath(rawScreenshot);
  // Legacy accountId was optional and not persisted by this manual flow.
  if (input.accountId != null && !parsePlainText(input.accountId, { min: 1, max: 120 })) throw new SubscriptionRequestError(400, "Invalid payment account");
  if (screenshotUrl && !screenshotUrl.startsWith("/objects/uploads/private/")) throw new SubscriptionRequestError(400, "Upload the payment screenshot through Athoo");
  return { planId, billingPeriod, paymentReference: reference || null, screenshotUrl: screenshotUrl || null, clientRequestId };
}
