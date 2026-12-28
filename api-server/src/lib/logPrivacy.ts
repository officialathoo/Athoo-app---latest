// Log only operational metadata. Arbitrary request bodies, error messages,
// SQL parameters and provider responses are never copied into structured logs.
const opaqueFields = new Set([
  "requestId", "jobId", "userId", "providerId", "customerId", "bookingId",
  "notificationId", "otpId", "uploadRef", "deliveryId", "campaignId",
  "invoiceId", "sessionId", "paymentId", "adminId", "callId", "documentId", "rateRequestId", "broadcastRequestId", "ruleId",
]);
const labelFields = new Set([
  "method", "jobName", "provider", "channel", "deliveryChannel", "role", "purpose",
  "status", "errorCode", "errorName", "code", "failure", "adapter", "event",
  "action", "type", "group", "mode", "level", "component", "operation", "source", "errorType", "selectedContact",
]);
const scalarFields = new Set([
  "status", "statusCode", "durationMs", "attempt", "attempts", "concurrency", "activeJobs",
  "requested", "accepted", "failed", "completed", "pending", "processing", "count",
  "checked", "reclaimed", "staleFailed", "cleaned", "warned", "restricted", "queuedForReview",
  "available", "configured", "enabled", "ok", "success", "durable", "accepting",
  "running", "invalidTokens", "errors", "bytes", "size", "port",
]);
const safeLabel = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const safeId = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{16,64})$/i;
const sensitiveDigits = /\d{7,}/;

function safeError(value: unknown): Record<string, unknown> {
  const error = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    type: typeof error.name === "string" && safeLabel.test(error.name) && !sensitiveDigits.test(error.name) ? error.name : "Error",
    ...(typeof error.code === "string" && /^(?:[0-9A-Z]{5}|[A-Z][A-Z0-9_]{1,63})$/.test(error.code) && !sensitiveDigits.test(error.code) ? { code: error.code } : {}),
    ...(typeof error.statusCode === "number" && Number.isInteger(error.statusCode) && error.statusCode >= 100 && error.statusCode <= 599 ? { statusCode: error.statusCode } : {}),
  };
}

export function safeLogFields(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).slice(0, 64)) {
    const field = value[key];
    if (key === "err" || key === "error") {
      if (field && typeof field === "object") result.err = safeError(field);
      else if (typeof field === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(field) && !sensitiveDigits.test(field)) result.errorCode = field;
    } else if (key === "route" && typeof field === "string" && /^\/[A-Za-z0-9_/:.*()-]{0,159}$/.test(field) && !sensitiveDigits.test(field)) {
      // Callers supply matched route templates, never the raw URL.
      result.route = field;
    } else if (opaqueFields.has(key) && typeof field === "string" && safeId.test(field) && !/^\d+$/.test(field)) {
      result[key] = field;
    } else if (labelFields.has(key) && typeof field === "string" && safeLabel.test(field) && !sensitiveDigits.test(field)) {
      result[key] = field;
    } else if ((scalarFields.has(key) || /^(?:[A-Za-z]+(?:Count|Ms|Seconds)|has[A-Z][A-Za-z]+)$/.test(key)) &&
               (typeof field === "boolean" || (typeof field === "number" && Number.isFinite(field)))) {
      result[key] = field;
    }
  }
  return result;
}

export function safeLogArguments(args: readonly unknown[]): [Record<string, unknown>, string?] | [string] {
  const first = args[0];
  // Event strings must be fixed, not interpolate account data. Also reject
  // obvious accidental credentials and personal identifiers in the event.
  const safeMessage = (message: unknown): string => {
    if (typeof message !== "string" || message.length > 250 ||
        /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|https?:\/\/|\d{7,}|(?:password|token|otp|code|pin|secret)\s*[:=]\s*\S+/i.test(message)) return "redacted log event";
    return message;
  };
  if (typeof first === "string") return [safeMessage(first)];
  return [
    first instanceof Error ? safeLogFields({ err: first }) :
      first && typeof first === "object" ? safeLogFields(first as Record<string, unknown>) : {},
    safeMessage(args[1]),
  ];
}
