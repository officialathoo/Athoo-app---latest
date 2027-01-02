import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import rateLimit from "express-rate-limit";
import { AUTH_ADMISSION_PATHS, authAdmissionOptions, authIdentityQuotaKey, canonicalAuthIdentity, validPasswordLogin } from "../src/lib/authAdmission.ts";
import { matchedRouteLabel, recordRequest, runtimeMetricsSnapshot } from "../src/lib/runtimeMetrics.ts";
import { rememberVisibleImages } from "../../athoo-app/utils/visibleImageIds.ts";
import { optimizeCloudinaryThumbnail } from "../../athoo-app/utils/thumbnailUrl.ts";

test("credentials are shape-checked and aliases consume one identity quota", () => {
  for (const value of ["+92 300 1234567", "03001234567", "3001234567", "0300-1234567"]) assert.equal(canonicalAuthIdentity(value), "03001234567");
  assert.equal(canonicalAuthIdentity("  User@Example.invalid  "), "user@example.invalid");
  assert.equal(canonicalAuthIdentity("x".repeat(321)), "");
  assert.ok(validPasswordLogin({ identifier: "test@example.invalid", password: "  with spaces " }));
  for (const invalid of [undefined, {}, { identifier: {}, password: "abc" }, { identifier: "test", password: ["a"] }, { identifier: "test", password: "x".repeat(1025) }]) {
    assert.equal(validPasswordLogin(invalid), false);
  }
});

test("shared IP admission rejects rotating identities before JSON parsing, permits session refresh", async t => {
  const app = express();
  app.use([...AUTH_ADMISSION_PATHS], rateLimit(authAdmissionOptions(3)));
  let parsed = 0;
  app.use(express.json(), (_req, _res, next) => { parsed += 1; next(); });
  app.post([...AUTH_ADMISSION_PATHS], (_req, res) => res.sendStatus(200));
  app.post("/api/auth/refresh", (_req, res) => res.sendStatus(200));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function request(path: string, identity: string) {
    return fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ identifier: identity }) });
  }
  for (const [i, path] of AUTH_ADMISSION_PATHS.slice(0, 3).entries()) assert.equal((await request(path, `user-${i}`)).status, 200);
  const blocked = await request(AUTH_ADMISSION_PATHS[3], "new-identity");
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.equal(parsed, 3);
  assert.equal((await request("/api/auth/refresh", "session")).status, 200);
});

test("runtime metric route templates distinguish routers and ignore unknown URLs", async t => {
  const app = express();
  const router = express.Router();
  app.use((req, res, next) => {
    res.once("finish", () => recordRequest(req.method, matchedRouteLabel(req.baseUrl, req.route?.path), res.statusCode, 35));
    next();
  });
  router.get("/:bookingId", (_req, res) => res.sendStatus(200));
  app.use("/api/bookings", router);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await fetch(origin + "/api/bookings/private-id");
  await fetch(origin + "/personal-email@example.invalid");
  const snapshot = runtimeMetricsSnapshot();
  assert.ok(snapshot.slowestRoutes.some(r => r.route === "GET /api/bookings/:bookingId"));
  assert.ok(snapshot.slowestRoutes.some(r => r.route === "GET /unmatched"));
  assert.doesNotMatch(JSON.stringify(snapshot), /private-id|personal-email/);
});

test("latency percentiles and abuse metrics are bounded even under high cardinality", () => {
  for (let i = 0; i < 100; i++) recordRequest("POST", "/api/test", i === 99 ? 429 : 200, i < 95 ? 80 : 200);
  const target = runtimeMetricsSnapshot().slowestRoutes.find(r => r.route === "POST /api/test")!;
  assert.equal(target.p95UpperBoundMs, 100);
  assert.equal(target.p99UpperBoundMs, 250);
  assert.ok(runtimeMetricsSnapshot().requests.rateLimited >= 1);
  for (let i = 0; i < 2000; i++) recordRequest("GET", `/static/${i}`, 200, 1);
  const snapshot = runtimeMetricsSnapshot(100);
  assert.ok(snapshot.requests.metricRoutes <= 512);
  assert.ok(Number.isFinite(snapshot.eventLoop.utilization));
  assert.ok(snapshot.eventLoop.utilization >= 0 && snapshot.eventLoop.utilization <= 1);
});

test("visible-image history is bounded and unchanged for repeat views", () => {
  const seen = rememberVisibleImages(new Set(), ["first", "second"], 3);
  assert.deepEqual([...seen], ["first", "second"]);
  assert.equal(rememberVisibleImages(seen, ["first"], 3), seen);
  assert.deepEqual([...rememberVisibleImages(seen, ["third", "fourth"], 3)], ["second", "third", "fourth"]);
});

test("avatar optimization does not modify signed, private, or untrusted image URLs", () => {
  const image = "https://res.cloudinary.com/athoo/image/upload/v123/profile.jpg";
  assert.equal(optimizeCloudinaryThumbnail(image, 192), "https://res.cloudinary.com/athoo/image/upload/f_auto,q_auto,w_192,c_limit/v123/profile.jpg");
  for (const url of ["/objects/private/profile.jpg", image + "?token=secret", "https://example.invalid/res.cloudinary.com/athoo/image/upload/v123/profile.jpg", "https://res.cloudinary.com/athoo/image/upload/s--signature--/v123/profile.jpg", "https://res.cloudinary.com/athoo/image/upload/f_auto/v123/profile.jpg"]) {
    assert.equal(optimizeCloudinaryThumbnail(url, 192), url);
  }
});

test("endpoint admission fallback groups rotating IPv6 addresses and preserves identity quotas", () => {
  const key = (ip: string, identity = "") => authIdentityQuotaKey("verify-otp", identity, ip);
  assert.equal(key("2001:db8:1:2200::1"), key("2001:db8:1:22ff::999"));
  assert.notEqual(key("2001:db8:1:2200::1"), key("2001:db8:1:2300::1"));
  assert.equal(key("::ffff:192.0.2.1"), key("192.0.2.1"));
  assert.equal(key("192.0.2.1", " USER@EXAMPLE.TEST "), key("192.0.2.2", "user@example.test"));
  assert.notEqual(key("192.0.2.1", "a@example.test"), key("192.0.2.1", "b@example.test"));
});
