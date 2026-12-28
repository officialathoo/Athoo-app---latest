import assert from "node:assert/strict";
import test from "node:test";
import pino from "pino";
import { Writable } from "node:stream";
import { safeLogArguments, safeLogFields } from "../src/lib/logPrivacy.ts";

test("log metadata excludes synthetic PII, credentials, raw SQL and provider responses", () => {
  const canary = "PRIVATE_CANARY_450912";
  const error = Object.assign(new Error("query params " + canary), { code: "23505", detail: canary });
  const result = safeLogFields({
    requestId: "60ccc350-dcb9-456a-8d12-d12e9982a678", route: "/api/bookings/:id",
    durationMs: 2, statusCode: 503, err: error, password: canary, otp: 450912,
    email: "test@example.invalid", phone: "+923001234567", cnic: 1234567890123,
    latitude: 33.2, longitude: 73.8, name: "Testperson", payload: { token: canary },
    req: { headers: { authorization: canary } }, response: canary, sql: canary,
    provider: "expo", errorCode: "DELIVERY_TIMEOUT",
  });
  assert.deepEqual(result, {
    requestId: "60ccc350-dcb9-456a-8d12-d12e9982a678", route: "/api/bookings/:id",
    durationMs: 2, statusCode: 503, err: { type: "Error", code: "23505" },
    provider: "expo", errorCode: "DELIVERY_TIMEOUT",
  });
  let line = "";
  const sink = new Writable({ write(chunk, _, done) { line += chunk.toString(); done(); } });
  const logger = pino({ hooks: { logMethod(args, method) { return method.apply(this, safeLogArguments(args) as typeof args); } } }, sink);
  logger.error({ ...result, error, privateField: canary }, "stable event");
  logger.info("otp=450912");
  logger.warn("provider response %s", canary);
  assert.doesNotMatch(line, /PRIVATE_CANARY|stack|test@example|450912/);
  assert.match(line, /60ccc350-dcb9-456a-8d12-d12e9982a678/);
});
