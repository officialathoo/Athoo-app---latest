import { parsePlainText } from "./contentSecurity.ts";
import { allowedRecord } from "./supportValidation.ts";
const REPORT_STATUSES = ["open", "under_review", "resolved", "dismissed"] as const;
export type ReportStatus = typeof REPORT_STATUSES[number];
export function isReportStatus(value: unknown): value is ReportStatus {
  return typeof value === "string" && (REPORT_STATUSES as readonly string[]).includes(value);
}

function boundedString(value: unknown, max: number, multiline = false): value is string {
  return parsePlainText(value, { min: 1, max, multiline }) !== null;
}

/** A booking is required before a reporter can identify an actual account. */
export function parseReportIssue(body: unknown) {
  const data = allowedRecord(body, ["bookingId", "reportedId", "reportedName", "category", "description", "clientRequestId"]);
  if (!data) return null;
  const { bookingId, reportedId, reportedName, category, description } = data;
  if (!boundedString(category, 80) || !boundedString(description, 4000, true)
      || (bookingId != null && !boundedString(bookingId, 128))
      || (reportedId != null && !boundedString(reportedId, 128))
      || (reportedName != null && !boundedString(reportedName, 160))) return null;
  return {
    bookingId: bookingId?.trim() || null,
    reportedId: reportedId?.trim() || null,
    reportedName: reportedName?.trim() || null,
    category: category.trim(),
    description: description.trim(),
  };
}

export function bookingReportCounterpart(booking: { customerId: string; providerId: string } | null | undefined, reporterId: string): string | null {
  if (!booking) return null;
  if (booking.customerId === reporterId) return booking.providerId === reporterId ? null : booking.providerId;
  if (booking.providerId === reporterId) return booking.customerId;
  return null;
}

export function parseReportReview(body: unknown) {
  const data = allowedRecord(body, ["status", "adminNote"]);
  if (!data) return null;
  const { status, adminNote } = data;
  if ((status !== undefined && !isReportStatus(status))
      || (adminNote != null && parsePlainText(adminNote, { max: 4000, multiline: true }) === null)
      || (status === undefined && adminNote === undefined)) return null;
  return { status: status as ReportStatus | undefined, adminNote: adminNote === undefined ? undefined : typeof adminNote === "string" ? adminNote.trim() || null : null };
}
