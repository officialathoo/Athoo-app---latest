const REPORT_STATUSES = ["open", "under_review", "resolved", "dismissed"] as const;
export type ReportStatus = typeof REPORT_STATUSES[number];
export function isReportStatus(value: unknown): value is ReportStatus {
  return typeof value === "string" && (REPORT_STATUSES as readonly string[]).includes(value);
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && value.trim().length > 0;
}

/** A booking is required before a reporter can identify an actual account. */
export function parseReportIssue(body: unknown) {
  const data = record(body);
  if (!data) return null;
  const { bookingId, reportedId, reportedName, category, description } = data;
  if (!boundedString(category, 80) || !boundedString(description, 4000)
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
  const data = record(body);
  if (!data) return null;
  const { status, adminNote } = data;
  if ((status !== undefined && !isReportStatus(status))
      || (adminNote != null && (typeof adminNote !== "string" || adminNote.length > 4000))
      || (status === undefined && adminNote === undefined)) return null;
  return { status: status as ReportStatus | undefined, adminNote: adminNote === undefined ? undefined : typeof adminNote === "string" ? adminNote.trim() || null : null };
}
