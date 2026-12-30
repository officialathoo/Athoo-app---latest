import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createOperationGate, createPayloadRetryIdentity } from "../../athoo-app/services/operationGate.ts";

test("support and booking reporting use synchronous gates and retain request IDs across identical retries", () => {
  const support = readFileSync(new URL("../../athoo-app/components/screens/ContactSupportScreen.tsx", import.meta.url),"utf8");
  const report = readFileSync(new URL("../../athoo-app/app/(customer)/booking-detail.tsx", import.meta.url),"utf8");
  for (const source of [support,report]) {
    assert.match(source,/const release = (?:submitGate|reportGate)\.acquire\(\)/);
    assert.match(source,/\.get\(JSON\.stringify\(payload\)/);
    assert.match(source,/await api\.(?:submitComplaint|reportIssue)\(\{ \.\.\.payload, clientRequestId \}\)/);
    assert.match(source,/finally \{\s*release\(\)/);
  }
  const gate=createOperationGate();
  const leases=Array.from({length:100},()=>gate.acquire());
  assert.equal(leases.filter(Boolean).length,1);
  leases[0]!();
  assert.ok(gate.acquire());
  const retry=createPayloadRetryIdentity();
  let count=0;
  const next=()=>String(++count);
  assert.equal(retry.get("payload",next),retry.get("payload",next));
  assert.notEqual(retry.get("payload",next),retry.get("changed",next));
  retry.clear();
  assert.equal(retry.get("changed",next),"3");
});
