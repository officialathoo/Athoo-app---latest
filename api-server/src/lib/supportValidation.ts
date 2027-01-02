import { createHash, randomUUID } from "node:crypto";
import { parsePlainText } from "./contentSecurity.ts";

export const SUPPORT_STATUSES = ["open", "in_progress", "resolved", "closed"] as const;
export const SUPPORT_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export type SupportStatus = typeof SUPPORT_STATUSES[number];
export type SupportPriority = typeof SUPPORT_PRIORITIES[number];

export function allowedRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  return Object.keys(body).every(key => keys.includes(key)) ? body : null;
}

export function parseClientRequestId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{16,128}$/.test(value) ? value : null;
}

// Stable, scoped UUID-shaped reference. Never accept a client supplied row ID.
// Missing request IDs retain the legacy behavior for installed older clients.
export function supportRequestIdentity(scope: string, actorId: string, requestId?: string): string {
  if (!requestId) return randomUUID();
  const hash = createHash("sha256").update(JSON.stringify([scope, actorId, requestId])).digest("hex");
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
}

function optionalNote(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return "";
  return parsePlainText(value, { max: 4000, multiline: true });
}

export function isSupportStatus(value: unknown): value is SupportStatus {
  return typeof value === "string" && (SUPPORT_STATUSES as readonly string[]).includes(value);
}
export function isSupportPriority(value: unknown): value is SupportPriority {
  return typeof value === "string" && (SUPPORT_PRIORITIES as readonly string[]).includes(value);
}

export function parseSupportSubmission(value: unknown) {
  const raw = allowedRecord(value, ["subject", "title", "message", "description", "body", "bookingId", "relatedBookingId", "priority", "mediaUrls", "clientRequestId"]);
  if (!raw) return null;
  const subject = parsePlainText(raw.subject ?? raw.title, { min: 3, max: 120 });
  const message = parsePlainText(raw.message ?? raw.description ?? raw.body, { min: 20, max: 4000, multiline: true });
  const bookingId = parsePlainText(raw.bookingId ?? raw.relatedBookingId ?? "", { max: 120 });
  const priority = parsePlainText(raw.priority ?? "normal", { max: 10 })?.toLowerCase();
  const clientRequestId = parseClientRequestId(raw.clientRequestId);
  if (!subject || !message || bookingId === null || !isSupportPriority(priority) || clientRequestId === null) return null;
  // Reject coercions, unsafe paths are checked by the existing clean-owned validator.
  if (raw.mediaUrls != null && (!Array.isArray(raw.mediaUrls) || raw.mediaUrls.length > 5 ||
      raw.mediaUrls.some(path => typeof path !== "string" || path.length > 1000))) return null;
  return { subject, message, bookingId, priority, mediaUrls: raw.mediaUrls, clientRequestId };
}

export function parseSupportStatusPatch(value: unknown) {
  const raw = allowedRecord(value, ["status", "priority", "adminNotes", "resolutionNote"]);
  if (!raw) return null;
  const status = raw.status;
  const priority = raw.priority;
  const adminNotes = optionalNote(raw.adminNotes);
  const resolutionNote = optionalNote(raw.resolutionNote);
  if ((status !== undefined && !isSupportStatus(status)) || (priority !== undefined && !isSupportPriority(priority)) ||
    adminNotes === null || resolutionNote === null || (status === undefined && priority === undefined && adminNotes === undefined) ||
    (resolutionNote !== undefined && status !== "resolved" && status !== "closed") ||
    (status === "resolved" && (resolutionNote?.length ?? 0) < 10)) return null;
  return { status: status as SupportStatus | undefined, priority: priority as SupportPriority | undefined, adminNotes, resolutionNote };
}

export function parseSupportNote(value: unknown) {
  const raw = allowedRecord(value, ["note", "isInternal", "clientRequestId"]);
  if (!raw || (raw.isInternal !== undefined && typeof raw.isInternal !== "boolean")) return null;
  const note = parsePlainText(raw.note, { min: 2, max: 4000, multiline: true });
  const clientRequestId = parseClientRequestId(raw.clientRequestId);
  if (!note || clientRequestId === null) return null;
  return { note, isInternal: raw.isInternal !== false, clientRequestId };
}

export function parseSupportAssignee(value: unknown): { assignedTo: string | null } | null {
  const raw = allowedRecord(value, ["assignedTo"]);
  if (!raw || !Object.hasOwn(raw, "assignedTo")) return null;
  if (raw.assignedTo === null || raw.assignedTo === "") return { assignedTo: null };
  const id = parsePlainText(raw.assignedTo, { min: 1, max: 128 });
  return id ? { assignedTo: id } : null;
}

export function sameSupportIntake(
  row: { subject: string; message: string; bookingId: string | null; priority: string; mediaUrls: string[] | null },
  input: { subject: string; message: string; bookingId: string | null; priority: string; mediaUrls: string[] },
) {
  // A staff change to priority makes the replay ambiguous. Return a conflict
  // rather than create a duplicate or falsely acknowledge changed details.
  return row.subject === input.subject && row.message === input.message && row.priority === input.priority &&
    (row.bookingId || "") === (input.bookingId || "") &&
    JSON.stringify(row.mediaUrls || []) === JSON.stringify(input.mediaUrls);
}
