import assert from "node:assert/strict";
import test from "node:test";
import { queueRetryDelayMs } from "../src/lib/queueRetryDelay.ts";

test("exponential queue retry has jitter at regular and capped delays", () => {
  assert.equal(queueRetryDelayMs(500, 1, () => 0), 400);
  assert.equal(queueRetryDelayMs(500, 2, () => 1), 1000);
  assert.equal(queueRetryDelayMs(500, 3, () => 0.5), 1800);
  assert.equal(queueRetryDelayMs(60_000, 20, () => 0), 240_000);
  assert.equal(queueRetryDelayMs(60_000, 20, () => 1), 300_000);
  assert.equal(queueRetryDelayMs(NaN, 1, () => 0), 400);
  assert.equal(queueRetryDelayMs(100, 1, () => 0), 100);
  const delays = new Set(Array.from({ length: 100 }, (_, i) => queueRetryDelayMs(500, 4, () => i / 100)));
  assert.equal(delays.size, 100);
});
