import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";

const fixture = process.env.RATE_LIMIT_TEST_FIXTURE;
assert.ok(fixture);

test("single-instance primary token bucket admits bounded bursts, returns 429 headers and refills", { timeout: 10_000 }, async (t) => {
  const child = spawn(process.execPath, [fixture], {
    env: { ...process.env, NODE_ENV: "production", JWT_SECRET: "local-http-test-key-only-not-production", RATE_LIMIT_STORE: "memory", RATE_LIMIT_GLOBAL_ALGORITHM: "token-bucket" },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const stopped = once(child, "exit");
  t.after(async () => { child.kill("SIGTERM"); await stopped; });
  const port = await Promise.race([
    once(child, "message").then(([port]) => port),
    stopped.then(([code]) => { throw Error("Fixture stopped before listening: " + code); }),
  ]);
  const read = path => fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000) });
  const results = await Promise.all(Array.from({ length: 6 }, () => read("/bucket")));
  assert.equal(results.filter(r => r.status === 204).length, 2);
  assert.equal(results.filter(r => r.status === 429).length, 4);
  const denied = results.find(r => r.status === 429);
  assert.equal(denied.headers.get("ratelimit-limit"), "2");
  assert.equal(denied.headers.get("x-ratelimit-limit"), "2");
  assert.equal(denied.headers.get("ratelimit-remaining"), "0");
  assert.ok(Number(denied.headers.get("retry-after")) >= 1);
  await Promise.all(results.map(r => r.arrayBuffer()));
  const independent = await read("/account-bucket");
  assert.equal(independent.status, 204);
  await independent.arrayBuffer();
  await new Promise(resolve => setTimeout(resolve, 1150));
  const refilled = await read("/bucket");
  assert.equal(refilled.status, 204);
  await refilled.arrayBuffer();
});
