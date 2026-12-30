import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSupportSubmission, parseSupportStatusPatch, parseSupportNote, parseSupportAssignee, supportRequestIdentity, sameSupportIntake } from "../src/lib/supportValidation.ts";
import { parseReportIssue, parseReportReview } from "../src/lib/reportIssueValidation.ts";

test("support intake and review reject mass assignment and malformed values, preserve legacy contracts", () => {
  const requestId = "fixture-assignment-request-001";
  const payload = { subject: "Booking issue", message: "This is a sufficiently detailed support request.", clientRequestId: requestId };
  const valid = parseSupportSubmission(payload);
  assert.ok(valid);
  assert.equal(valid.priority, "normal");
  assert.equal(parseSupportSubmission({ title: payload.subject, description: payload.message })?.subject, payload.subject);
  for (const value of [false, {}, [], 123, "bad", "x".repeat(129)]) {
    assert.equal(parseSupportSubmission({ ...payload, clientRequestId: value }), null);
    assert.equal(parseSupportStatusPatch({ status: value }), null);
    if (value === false) assert.equal(parseSupportNote({note:"Valid note",isInternal:false})?.isInternal,false);
    else assert.equal(parseSupportNote({ note: "Valid note", isInternal: value }), null);
  }
  for (const input of [{ ...payload, role: "admin" }, { ...payload, priority: "impossible" }, { ...payload, mediaUrls: [{}] }, { ...payload, mediaUrls: Array(6).fill("path") }]) assert.equal(parseSupportSubmission(input), null);
  assert.equal(parseSupportStatusPatch({ status: "resolved", resolutionNote: "too short" }), null);
  assert.ok(parseSupportStatusPatch({ status: "resolved", resolutionNote: "A clear resolution note" }));
  assert.ok(parseSupportStatusPatch({ adminNotes: "Private detail" }));
  assert.equal(parseSupportStatusPatch({ status: "open", resolvedBy: "owner" }), null);
  assert.equal(parseSupportAssignee({}), null);
  assert.deepEqual(parseSupportAssignee({ assignedTo: null }), { assignedTo: null });
  assert.equal(parseSupportNote({ note: "Secret", isInternal: "false" }), null);
  assert.equal(parseReportIssue({category:"Other",description:"Test complaint",status:"resolved"}), null);
  assert.equal(parseReportReview({status:"resolved", resolvedBy:"attacker"}), null);
  assert.ok(parseReportReview({adminNote:"Internal note"}));
});

test("request identities are actor + operation scoped and replay comparison is exact", () => {
  const id = "synthetic-request-identifier";
  const a = supportRequestIdentity("support-ticket", "actor-1", id);
  assert.match(a, /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-a[a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(a, supportRequestIdentity("support-ticket", "actor-1", id));
  assert.notEqual(a, supportRequestIdentity("support-ticket", "actor-2", id));
  assert.notEqual(a, supportRequestIdentity("report-issue", "actor-1", id));
  assert.notEqual(supportRequestIdentity("support-ticket","actor-1"), supportRequestIdentity("support-ticket","actor-1"));
  const row={subject:"Booking issue",message:"Detailed request.",bookingId:"",priority:"normal",mediaUrls:[]};
  assert.ok(sameSupportIntake(row,row));
  assert.ok(!sameSupportIntake(row,{...row,message:"Different request"}));
  assert.ok(!sameSupportIntake(row,{...row,priority:"urgent"}));
  const burst = new Set(Array.from({length:1000}, (_,i)=>supportRequestIdentity("support-ticket","actor-1",id+i)));
  assert.equal(burst.size,1000);
});
