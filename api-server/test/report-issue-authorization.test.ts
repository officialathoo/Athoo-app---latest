import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { bookingReportCounterpart, parseReportIssue, parseReportReview, isReportStatus } from "../src/lib/reportIssueValidation.ts";

test("only actual participants can resolve their booking counterpart", () => {
  const booking = { customerId: "customer-a", providerId: "provider-b" };
  assert.equal(bookingReportCounterpart(booking, "customer-a"), "provider-b");
  assert.equal(bookingReportCounterpart(booking, "provider-b"), "customer-a");
  assert.equal(bookingReportCounterpart(booking, "different-user"), null);
  assert.equal(bookingReportCounterpart(undefined, "customer-a"), null);
  assert.equal(bookingReportCounterpart({ customerId: "same", providerId: "same" }, "same"), null);
});

test("malformed and oversized report data is rejected before database work", () => {
  const valid = { bookingId: "booking-a", reportedId: "provider-a", category: " Service ", description: " Report " };
  assert.deepEqual(parseReportIssue(valid), { bookingId: "booking-a", reportedId: "provider-a", reportedName: null, category: "Service", description: "Report" });
  for (const value of [null, [], {}, { ...valid, bookingId: {} }, { ...valid, reportedId: 12 }, { ...valid, description: "x".repeat(4001) }, { ...valid, category: " " }, { ...valid, reportedName: "x".repeat(161) }]) assert.equal(parseReportIssue(value), null);
});

test("review mutations allow only known statuses and bounded optional notes", () => {
  assert.equal(isReportStatus("dismissed"), true);
  assert.equal(isReportStatus(["resolved"]), false);
  assert.deepEqual(parseReportReview({ status: "resolved", adminNote: " Done " }), { status: "resolved", adminNote: "Done" });
  assert.deepEqual(parseReportReview({ adminNote: null }), { status: undefined, adminNote: null });
  for (const value of [{}, { status: "arbitrary" }, { status: null }, { adminNote: 4 }, { adminNote: "x".repeat(4001) }]) assert.equal(parseReportReview(value), null);
});

test("route binds booking lookup to reporter and never looks up a client-supplied unrelated account", () => {
  const source = fs.readFileSync(new URL("../src/routes/report-issues.ts", import.meta.url), "utf8");
  assert.match(source, /and\(eq\(bookingsTable\.id, bookingId\), or\(eq\(bookingsTable\.customerId, reporterId\), eq\(bookingsTable\.providerId, reporterId\)\)\)/);
  assert.match(source, /reportedId && reportedId !== counterpart/);
  assert.match(source, /where: eq\(usersTable\.id, counterpart\)/);
  assert.match(source, /requirePermission\("support.write"\)/);
  assert.match(source, /where\(eq\(reportIssuesTable\.id, req\.params\.id as string\)\)\.returning\(\)/);
});
