import assert from "node:assert/strict";
import test from "node:test";
import { retryQueueFinalization, queueFailureLabel } from "../src/lib/queueFinalization.ts";

test("finalization retries only the operation, with bounded jitter", async () => {
  const delays: number[] = [];
  let attempts = 0;
  const result = await retryQueueFinalization(async () => {
    if (++attempts < 3) throw new Error("temporary failure");
    return "completed";
  }, async ms => { delays.push(ms); }, () => 0.5);
  assert.equal(result, "completed");
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [80, 160]);
  attempts = 0;
  await assert.rejects(retryQueueFinalization(async () => { attempts++; throw Error("unavailable"); }, async () => {}, () => 0.5));
  assert.equal(attempts, 3);
});

test("queue diagnostics never include provider response body or credentials", () => {
  const error = Object.assign(new Error("token=secret email=person@example.test database internal details"), { code: "ECONNRESET" });
  assert.equal(queueFailureLabel(error), "Job operation failed (Error:ECONNRESET)");
  assert.equal(queueFailureLabel({ name: "secret value", code: "secret value" }), "Job operation failed (Error)");
});
