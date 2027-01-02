import assert from "node:assert/strict";
import test from "node:test";
import { hasMetricsAccess } from "../src/lib/metricsAccess.ts";

test("metrics access fails closed outside explicitly local development and test environments", () => {
  for (const env of ["production", "staging", undefined]) {
    assert.equal(hasMetricsAccess(undefined, undefined, env), false);
    assert.equal(hasMetricsAccess("synthetic-token", "wrong-token", env), false);
    assert.equal(hasMetricsAccess("synthetic-token", ["synthetic-token"], env), false);
    assert.equal(hasMetricsAccess("synthetic-token", "synthetic-token", env), true);
  }
  assert.equal(hasMetricsAccess(undefined, undefined, "development"), true);
});
