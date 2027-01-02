import test from "node:test";
import assert from "node:assert/strict";
import { createLocalTokenBuckets, createLocalFixedWindows, privateQuotaKey, isPublicFallbackRead, REDIS_TOKEN_BUCKET_LUA } from "../src/lib/tokenBucket.ts";

test("outage budget permits only bounded bursts and refills deterministically", () => {
  let clock = 0;
  const limiter = createLocalTokenBuckets(3, 3000, 2, () => clock);
  assert.deepEqual([0, 1, 2, 3].map(() => limiter.consume("client-a").allowed), [true, true, true, false]);
  clock = 1000;
  assert.equal(limiter.consume("client-a").allowed, true);
  assert.equal(limiter.consume("client-a").allowed, false);
  assert.equal(limiter.consume("client-b").allowed, true);
  assert.equal(limiter.consume("client-c").allowed, false);
  assert.equal(limiter.size(), 2);
  clock = 8000;
  assert.equal(limiter.consume("client-c").allowed, true);
  assert.ok(limiter.size() <= 2);
});

test("fallback excludes authenticated reads and all non-allowlisted paths", () => {
  for (const path of ["/categories", "/marketing/banners", "/marketing/announcements", "/compatibility"]) assert.equal(isPublicFallbackRead("GET", path, undefined, undefined), true);
  for (const [method, path, token, cookie] of [["POST", "/categories"], ["GET", "/categories", "Bearer test"], ["GET", "/categories", undefined, "session=test"], ["GET", "/auth/login"], ["GET", "/payments"], ["GET", "/categories/private"], ["POST", "/compatibility"], ["GET", "/compatibility", "Bearer test"], ["GET", "/compatibility/private"]]) assert.equal(isPublicFallbackRead(method!, path!, token, cookie), false);
});

test("quota keys separate namespaces and scopes without exposing identities", () => {
  const identity = "private-user-id";
  const key = privateQuotaKey("staging", "api-token", identity, "a-test-only-secret");
  assert.ok(key.startsWith("rl:staging:public-platform:v2:api-token:"));
  assert.ok(!key.includes(identity));
  assert.notEqual(key, privateQuotaKey("production", "api-token", identity, "a-test-only-secret"));
  assert.notEqual(key, privateQuotaKey("staging", "api-ip", identity, "a-test-only-secret"));
  assert.match(REDIS_TOKEN_BUCKET_LUA, /redis.call\('TIME'\)/);
  assert.match(REDIS_TOKEN_BUCKET_LUA, /redis.call\('PEXPIRE'/);
});

test("local primary buckets preserve active quotas and re-use only expired capacity", () => {
  let clock = 0;
  const limiter = createLocalTokenBuckets(2, 1000, 3, () => clock);
  assert.equal(limiter.consume("a").allowed, true);
  clock = 1;
  assert.equal(limiter.consume("b").allowed, true);
  clock = 2;
  assert.equal(limiter.consume("c").allowed, true);
  clock = 1000;
  assert.equal(limiter.consume("a").allowed, true); // A moved to newest position.
  assert.equal(limiter.consume("d").allowed, false);
  clock = 2001;
  assert.equal(limiter.consume("d").allowed, true); // Only B expired.
  assert.equal(limiter.size(), 3);
  assert.equal(limiter.consume("e").allowed, false); // C not expired yet.
  clock = 2002;
  assert.equal(limiter.consume("e").allowed, true);
  assert.equal(limiter.size(), 3);
  limiter.reset("a");
  assert.equal(limiter.size(), 2);
});

test("public form fixed windows cap memory without resetting active IP quotas", () => {
  let clock = 0;
  const limiter = createLocalFixedWindows(5, 600000, 3, () => clock);
  for (let i = 1; i <= 5; i++) assert.equal(limiter.consume("a").totalHits, i);
  assert.equal(limiter.consume("a").totalHits, 6);
  clock = 1;
  assert.equal(limiter.consume("b").totalHits, 1);
  clock = 2;
  assert.equal(limiter.consume("c").totalHits, 1);
  for (let i=0; i<10000; i++) assert.equal(limiter.consume("attacker-"+i).totalHits, 6);
  assert.equal(limiter.size(), 3);
  clock = 599999;
  assert.equal(limiter.consume("a").totalHits, 6);
  assert.equal(limiter.consume("d").retryAfterMs, 1);
  clock = 600000;
  assert.equal(limiter.consume("d").totalHits, 1);
  assert.equal(limiter.consume("b").totalHits, 2);
  assert.equal(limiter.size(), 3);
});
