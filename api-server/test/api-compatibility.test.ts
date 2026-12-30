import assert from "node:assert/strict";
import test from "node:test";
import { buildCompatibilityResponse, canonicalVersionedRead, parseNativeVersion, V1_PUBLIC_READS } from "../src/domain/apiCompatibility.ts";

test("only explicitly supported, safe-versioned reads are canonicalized, preserving query", () => {
  for (const [alias, path] of Object.entries(V1_PUBLIC_READS)) {
    assert.equal(canonicalVersionedRead("GET", alias + "/?platform=android&version=2.2.0"), path + "?platform=android&version=2.2.0");
    assert.equal(canonicalVersionedRead("HEAD", alias), path);
    assert.equal(canonicalVersionedRead("OPTIONS", alias), path);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(canonicalVersionedRead(method, alias), null);
  }
  for (const path of ["/api/v2/categories", "/api/v1/auth/login", "/api/v1/me", "/api/v1/admin/payments", "/api/v1/ws/events", "/api/v1/categories/1", "/api/v1/categories%2F", "/API/v1/categories", "/api/v1//categories", "/api/v1/categories/..", "/api/v1/categories//", "/api/v1/constructor", "/api/v1/__proto__", "/api/categories"]) assert.equal(canonicalVersionedRead("GET", path), null, path);
});

test("native release comparisons respect numeric components and OS-specific policy", () => {
  const config = {APP_ANDROID_MIN_SUPPORTED_VERSION: "2.2.0", APP_ANDROID_RECOMMENDED_VERSION: "2.10.0", APP_IOS_MIN_SUPPORTED_VERSION: "1.0.0"};
  const get = (platform: string, version: string) => buildCompatibilityResponse({platform,version}, config)!;
  assert.equal(get("android","2.1.99").client.status,"below_minimum");
  assert.equal(get("android","2.2.0").client.status,"update_recommended");
  assert.equal(get("android","2.10.0").client.status,"supported");
  assert.equal(get("android","3.0.0").client.status,"supported");
  assert.equal(get("ios","2.2.0").client.status,"supported");
  assert.equal(get("android","1.0.0").enforcement,"advisory");
  assert.equal(buildCompatibilityResponse({},config)?.client.status,"unknown");
  assert.equal(buildCompatibilityResponse({platform:"ios",version:"2.2.0"}, {})?.client.status,"not_configured");
  for (const env of [{APP_ANDROID_MIN_SUPPORTED_VERSION:"2.10.0",APP_ANDROID_RECOMMENDED_VERSION:"2.2.0"},{APP_ANDROID_MIN_SUPPORTED_VERSION:"oops",APP_ANDROID_RECOMMENDED_VERSION:"3.0.0"}]) {
    assert.equal(buildCompatibilityResponse({platform:"android",version:"2.2.0"},env)?.client.status,"not_configured");
  }
});

test("malformed or duplicated parameters are rejected without returning raw values", () => {
  for (const version of ["", "2", "2.2", "02.2.0", "2.2.0-beta", "2.2.0 ", "v2.2.0", "9999999.2.0", "2.2.0\n", ["2.2.0"], {}, 2, null]) assert.equal(parseNativeVersion(version),null);
  for (const query of [{platform:"web",version:"2.2.0"},{platform:"android"},{version:"2.2.0"},{platform:["android","ios"],version:"2.2.0"},{platform:"android",version:["2.2.0","2.2.0"]},{platform:"android",version:"<script>"},{other:"2.2.0"}]) assert.equal(buildCompatibilityResponse(query,{}),null);
});
