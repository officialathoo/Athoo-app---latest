#!/usr/bin/env node

const baseUrl = String(process.env.PERF_API_BASE_URL || "http://127.0.0.1:5000").replace(/\/$/, "");
const concurrency = integerOption("PERF_CONCURRENCY", 10, 1, 100);
const requestsPerRoute = integerOption("PERF_REQUESTS_PER_ROUTE", 50, 1, 5000);
const p95LimitMs = integerOption("PERF_P95_LIMIT_MS", 750, 1, 10000);
const errorRateLimit = Number(process.env.PERF_ERROR_RATE_LIMIT || 0.01);
if (!Number.isFinite(errorRateLimit) || errorRateLimit < 0 || errorRateLimit > 1) {
  throw new Error("PERF_ERROR_RATE_LIMIT must be between 0 and 1.");
}

function integerOption(name, fallback, min, max) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}
const token = String(process.env.PERF_ACCESS_TOKEN || "").trim();
const routes = String(process.env.PERF_ROUTES || "/api/health,/api/categories,/api/settings/public")
  .split(",").map((value) => value.trim()).filter(Boolean);

if (!routes.length) throw new Error("PERF_ROUTES must include at least one route");
if (routes.some((route) => !route.startsWith("/") || route.startsWith("//") || route.includes("\\"))) {
  throw new Error("PERF_ROUTES must contain API paths on the verified origin.");
}
if (!/^https:\/\//.test(baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl)) {
  throw new Error("Remote performance targets must use HTTPS");
}

const expectedEnvironment = String(process.env.PERF_EXPECTED_DEPLOYMENT_ENVIRONMENT || "").trim();
if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname) && !expectedEnvironment) {
  throw new Error("PERF_EXPECTED_DEPLOYMENT_ENVIRONMENT is required for remote performance tests.");
}
if (expectedEnvironment) {
  const response = await fetch(`${baseUrl}/api/healthz`, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || (await response.json()).release?.environment !== expectedEnvironment) {
    throw new Error("Performance target did not report the expected deployment environment.");
  }
}

const headers = token ? { Authorization: `Bearer ${token}` } : {};
const results = [];

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

async function runRoute(path) {
  const latencies = [];
  let errors = 0;
  let cacheHits = 0;
  let cacheStores = 0;
  let index = 0;
  const started = performance.now();
  async function worker() {
    while (true) {
      const current = index++;
      if (current >= requestsPerRoute) return;
      const requestStarted = performance.now();
      try {
        const response = await fetch(`${baseUrl}${path}`, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
        await response.arrayBuffer();
        if (!response.ok) errors += 1;
        if (response.headers.get("x-athoo-cache") === "micro-hit") cacheHits += 1;
        if (response.headers.get("x-athoo-cache") === "micro-store") cacheStores += 1;
      } catch {
        errors += 1;
      } finally {
        latencies.push(performance.now() - requestStarted);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, requestsPerRoute) }, worker));
  const durationMs = performance.now() - started;
  return {
    path,
    requests: requestsPerRoute,
    errors,
    errorRate: errors / requestsPerRoute,
    microCacheHitRate: cacheHits + cacheStores > 0 ? cacheHits / (cacheHits + cacheStores) : null,
    p50Ms: Math.round(percentile(latencies, 0.5)),
    p95Ms: Math.round(percentile(latencies, 0.95)),
    p99Ms: Math.round(percentile(latencies, 0.99)),
    requestsPerSecond: Math.round((requestsPerRoute / Math.max(0.001, durationMs / 1000)) * 100) / 100,
  };
}

for (const route of routes) results.push(await runRoute(route));
console.table(results);
const failed = results.filter((result) => result.p95Ms > p95LimitMs || result.errorRate > errorRateLimit);
if (failed.length) {
  console.error(JSON.stringify({ status: "failed", p95LimitMs, errorRateLimit, failed }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ status: "passed", baseUrl, concurrency, requestsPerRoute, p95LimitMs, errorRateLimit, results }, null, 2));
