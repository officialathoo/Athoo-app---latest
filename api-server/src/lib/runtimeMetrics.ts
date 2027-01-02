import { performance } from "node:perf_hooks";

const LATENCY_BOUNDS = [5, 10, 20, 50, 75, 100, 150, 250, 500, 1000, 2500, 5000, 10000, 30000] as const;
const MAX_ROUTE_LABELS = 512;
const UNKNOWN_ROUTE = "/unmatched";
const OVERFLOW_ROUTE = "OTHER /overflow";
type RouteMetric = { count: number; errors: number; totalMs: number; maxMs: number; buckets: number[] };

const startedAt = Date.now();
const routes = new Map<string, RouteMetric>();
let activeRequests = 0;
let totalRequests = 0;
let totalErrors = 0;
let rateLimited = 0;
let authFailures = 0;
let abortedRequests = 0;
const allLatency = emptyMetric();

function emptyMetric(): RouteMetric {
  return { count: 0, errors: 0, totalMs: 0, maxMs: 0, buckets: Array(LATENCY_BOUNDS.length + 1).fill(0) };
}

// Use only Express route templates, NEVER req.path or req.originalUrl. Every
// router mount in Athoo is static. Before routing (429, CORS, 404, etc.) use
// a fixed label rather than an attacker-controlled path or private object ID.
export function matchedRouteLabel(baseUrl: string, template: unknown): string {
  if (typeof template !== "string" || !template.startsWith("/") || template.length > 180) return UNKNOWN_ROUTE;
  if (baseUrl.length > 100 || !/^(?:\/[a-z0-9_-]+)*$/i.test(baseUrl)) return UNKNOWN_ROUTE;
  const label = (baseUrl + template).replace(/\/$/, "") || "/";
  return label.length <= 200 ? label : UNKNOWN_ROUTE;
}

function routeKey(method: string, path: string): string {
  const verb = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i.test(method) ? method.toUpperCase() : "OTHER";
  const key = `${verb} ${typeof path === "string" && path.length <= 200 ? path : UNKNOWN_ROUTE}`;
  return routes.has(key) || routes.size < MAX_ROUTE_LABELS - 1 ? key : OVERFLOW_ROUTE;
}

export function beginRequest(): () => void {
  activeRequests += 1;
  totalRequests += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    activeRequests = Math.max(0, activeRequests - 1);
  };
}

function observe(metric: RouteMetric, durationMs: number, statusCode: number): void {
  metric.count += 1;
  metric.totalMs += durationMs;
  metric.maxMs = Math.max(metric.maxMs, durationMs);
  if (statusCode >= 500) metric.errors += 1;
  const bin = LATENCY_BOUNDS.findIndex(bound => durationMs <= bound);
  metric.buckets[bin === -1 ? LATENCY_BOUNDS.length : bin]! += 1;
}

function percentileUpperBound(metric: RouteMetric, quantile: number): number | null {
  if (!metric.count) return null;
  const rank = Math.ceil(metric.count * quantile);
  let count = 0;
  for (let i = 0; i < LATENCY_BOUNDS.length; i++) {
    count += metric.buckets[i]!;
    if (count >= rank) return LATENCY_BOUNDS[i]!;
  }
  // No artificial 30-second ceiling: the sample is above the final bin.
  return null;
}
function latency(metric: RouteMetric) {
  return {
    p50UpperBoundMs: percentileUpperBound(metric, 0.5),
    p95UpperBoundMs: percentileUpperBound(metric, 0.95),
    p99UpperBoundMs: percentileUpperBound(metric, 0.99),
    overMaxBucket: metric.buckets[LATENCY_BOUNDS.length],
  };
}

export function recordRequest(method: string, path: string, statusCode: number, durationMs: number): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  const key = routeKey(method, path);
  const current = routes.get(key) || emptyMetric();
  observe(current, durationMs, statusCode);
  observe(allLatency, durationMs, statusCode);
  if (statusCode >= 500) totalErrors += 1;
  if (statusCode === 429) rateLimited += 1;
  if (statusCode === 401 || statusCode === 403 || statusCode === 423) authFailures += 1;
  if (statusCode === 499) abortedRequests += 1;
  routes.set(key, current);
}

export function runtimeMetricsSnapshot(limit = 25) {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), 100)) : 25;
  const slowest = [...routes.entries()]
    .map(([route, value]) => ({
      route,
      count: value.count,
      errors: value.errors,
      averageMs: Math.round((value.totalMs / Math.max(1, value.count)) * 100) / 100,
      maxMs: Math.round(value.maxMs * 100) / 100,
      ...latency(value),
    }))
    .sort((a, b) => b.averageMs - a.averageMs)
    .slice(0, safeLimit);

  const memory = process.memoryUsage();
  return {
    startedAt: new Date(startedAt).toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    requests: { active: activeRequests, total: totalRequests, serverErrors: totalErrors, rateLimited, authFailures, abortedRequests, latency: latency(allLatency), metricRoutes: routes.size },
    memory: {
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
    },
    eventLoop: { utilization: performance.eventLoopUtilization().utilization },
    slowestRoutes: slowest,
  };
}
