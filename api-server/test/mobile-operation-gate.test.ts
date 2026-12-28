import test from "node:test";
import assert from "node:assert/strict";
import { createLatestOperation, createOperationGate, createPayloadRetryIdentity, parseWholeRupees } from "../../athoo-app/services/operationGate.ts";

test("100 concurrent taps acquire only one lease; stale release cannot unlock a new mutation", async () => {
  const gate = createOperationGate();
  const leases = await Promise.all(Array.from({ length: 100 }, async () => gate.acquire()));
  const first = leases.filter(Boolean);
  assert.equal(first.length, 1);
  first[0]!();
  const second = gate.acquire();
  assert.ok(second);
  first[0]!();
  assert.equal(gate.acquire(), undefined);
  second();
  assert.ok(gate.acquire());
});

test("superseded and cancelled requests cannot publish results even when transport ignores cancellation", async () => {
  const gate = createLatestOperation();
  const stale = gate.begin();
  const latest = gate.begin();
  assert.equal(stale.signal.aborted, true);
  stale.cancel();
  assert.equal(latest.isCurrent(), true);
  const results: number[] = [];
  await Promise.all(Array.from({ length: 100 }, (_, i) => Promise.resolve().then(() => {
    if (stale.isCurrent()) results.push(i);
  })));
  assert.deepEqual(results, []);
  gate.cancel();
  assert.equal(latest.isCurrent(), false);
  assert.equal(latest.signal.aborted, true);
});

test("monetary input never silently strips decimal, negative, exponent or punctuation", () => {
  for (const invalid of ["1.5", "-50", "1e3", "2,500", "12abc", "", "9007199254740992"]) {
    assert.equal(parseWholeRupees(invalid), undefined, invalid);
  }
  assert.equal(parseWholeRupees(" 2500 "), 2500);
  assert.equal(parseWholeRupees("0"), 0);
  assert.equal(parseWholeRupees("49", 50), undefined);
  assert.equal(parseWholeRupees("50", 50), 50);
  assert.equal(parseWholeRupees("10000001", 50, 10000000), undefined);
});

test("subscription retry identity is stable only while canonical payload is unchanged", () => {
  const retry = createPayloadRetryIdentity();
  let sequence = 0;
  const make = () => String(++sequence);
  assert.equal(retry.get("plan-a/monthly/receipt-a", make), "1");
  assert.equal(retry.get("plan-a/monthly/receipt-a", make), "1");
  assert.equal(retry.get("plan-a/yearly/receipt-a", make), "2");
  assert.equal(retry.get("plan-a/yearly/receipt-b", make), "3");
  retry.clear();
  assert.equal(retry.get("plan-a/yearly/receipt-b", make), "4");
});
