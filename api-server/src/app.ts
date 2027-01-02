import { isInProcessCacheEnabled } from "./lib/infrastructureConfiguration";
import { ipKeyGenerator } from "express-rate-limit";
import { verifyRequestToken } from "./middlewares/auth";
import { signedAuthQuotaKey } from "./lib/requestAuthQuota";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import type {} from "pino-http"; // Express req.log / res.log type augmentation
import { rateLimit, rateLimitPublicFallback, RateLimitStoreUnavailable, getRateLimitStoreStatus } from "./lib/rateLimits";
import router from "./routes";
import { logger } from "./lib/logger";
import { requestTrace } from "./lib/requestTrace";
import { getPlatformSettings } from "./lib/admin";
import { queueStats } from "./lib/queue";
import { beginRequest, recordRequest, matchedRouteLabel } from "./lib/runtimeMetrics";
import { AUTH_ADMISSION_PATHS, authAdmissionOptions, authIdentityQuotaKey, canonicalAuthIdentity } from "./lib/authAdmission";
import { getRuntimeEmailConfigurationStatus } from "./lib/email";
import { getMapConfigurationStatus } from "./lib/mapConfiguration";
import { getRuntimeMapOverrides } from "./lib/mapRuntime";
import { getRuntimePushConfigurationStatus } from "./lib/push";
import { getOtpDeliveryConfigurationStatus } from "./lib/otpDelivery";
import { getStorageConfigurationStatus } from "./lib/storageProvider";
import { getUploadScannerStatus } from "./lib/uploadScanner";
import { getReleaseIdentity } from "./lib/releaseIdentity";
import { getCallConfigurationStatus } from "./lib/callConfiguration";
import { buildCompatibilityResponse, canonicalVersionedRead } from "./domain/apiCompatibility";

const app: Express = express();
// Disable weak ETag 304s on dynamic mobile/admin API data; Athoo uses realtime events and explicit client caching instead.
app.disable("etag");

const healthLimiterPaths = new Set(["/health", "/healthz", "/healthz/deep", "/healthz/ready", "/healthz/metrics"]);
const livenessPaths = new Set(["/", "/api/health", "/api/healthz", "/api/healthz/deep", "/api/healthz/ready"]);

const trustProxyRaw = String(process.env.TRUST_PROXY || "false").trim();
let trustProxy: boolean | number | string = trustProxyRaw;
if (trustProxyRaw === "false") trustProxy = false;
else if (trustProxyRaw === "true") trustProxy = 1;
else if (/^\d+$/.test(trustProxyRaw)) trustProxy = Number(trustProxyRaw);
app.set("trust proxy", trustProxy);

// Canonicalize only exact, explicitly certified read aliases before every
// path-sensitive middleware. One global quota/cache/auth path for both forms.
app.use((req, res, next) => {
  const canonical = canonicalVersionedRead(req.method, req.url);
  if (canonical !== null) {
    req.url = canonical;
    res.setHeader("X-Athoo-API-Version", "1");
  }
  next();
});

app.use(requestTrace);

app.use((req: Request, res: Response, next: NextFunction) => {
  const startedAt = performance.now();
  const endActive = beginRequest();
  let completed = false;
  const complete = () => {
    if (completed) return;
    completed = true;
    endActive();
    const durationMs = performance.now() - startedAt;
    const route = matchedRouteLabel(req.baseUrl, req.route?.path);
    const statusCode = res.writableFinished ? res.statusCode : 499;
    recordRequest(req.method, route, statusCode, durationMs);
    const fields = { method: req.method, route, statusCode, durationMs: Math.round(durationMs), requestId: req.id };
    if (durationMs >= Number(process.env.SLOW_REQUEST_MS || 1000) || statusCode >= 500) logger.warn(fields, "request completed");
    else logger.info(fields, "request completed");
  };
  res.once("finish", complete);
  res.once("close", complete);
  next();
});

// Reuse the application sink, not request-derived child bindings (which Pino
// serializes outside the logMethod hook). requestTrace supplies correlation.
app.use((req, res, next) => {
  req.log = logger;
  res.log = logger;
  next();
});

// Production API traffic must arrive over HTTPS. Reverse proxies such as Render
// communicate the original scheme through X-Forwarded-Proto. Health probes and
// the root status endpoint remain available to the hosting platform.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (process.env.NODE_ENV !== "production") return next();
  const path = req.path || "";
  if (livenessPaths.has(path.replace(/\/$/, "") || "/")) return next();
  if (req.secure) return next();
  return res.status(426).json({ error: "HTTPS is required", code: "HTTPS_REQUIRED" });
});

app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  referrerPolicy: { policy: "no-referrer" },
  hsts: process.env.NODE_ENV === "production" ? { maxAge: 31_536_000, includeSubDomains: true, preload: true } : false,
}));
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});
const corsOrigin = (process.env.CORS_ORIGINS || process.env.CORS_ORIGIN || "").trim();
const domainOrigins = [
  process.env.ADMIN_BASE_URL,
  process.env.APP_BASE_URL,
  process.env.API_BASE_URL,
]
  .map((value) => String(value || "").trim().replace(/\/$/, ""))
  .filter(Boolean);

const allowedOrigins = new Set(
  corsOrigin && corsOrigin !== "*"
    ? corsOrigin.split(",").map((item) => item.trim().replace(/\/$/, "")).filter(Boolean)
    : domainOrigins,
);
const allowDevelopmentOrigins = process.env.NODE_ENV !== "production" && allowedOrigins.size === 0;

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true); // native mobile and server-to-server clients
      if (allowDevelopmentOrigins || allowedOrigins.has(origin.replace(/\/$/, ""))) return callback(null, true);
      return callback(new Error("CORS origin denied"));
    },
    credentials: true,
    exposedHeaders: ["X-Request-Id", "Retry-After", "X-RateLimit-Limit", "X-RateLimit-Remaining", "RateLimit-Reset", "X-Athoo-API-Version"],
  }),
);
// Gzip/deflate compression for all responses (skip already-compressed payloads).
// Cuts JSON response size ~70% on typical admin/list endpoints.
app.use(compression({ threshold: 1024 }));

app.use(["/api/health", "/api/healthz/deep", "/api/healthz/ready"], (_req, res, next) => {
  if (!app.locals.draining) return next();
  res.setHeader("Cache-Control", "no-store");
  res.status(503).json({ status: "draining" });
});

// Global API rate limit. Auth endpoints have stricter per-identity limits below.
// Tune with env vars per hosting provider/instance size.
const GLOBAL_RATE_LIMIT_WINDOW_MS = Number(process.env.GLOBAL_RATE_LIMIT_WINDOW_MS || 60_000);
const GLOBAL_RATE_LIMIT_MAX = Number(process.env.GLOBAL_RATE_LIMIT_MAX || 600);
app.use(
  "/api",
  rateLimitPublicFallback(rateLimit("api-ip", {
    windowMs: GLOBAL_RATE_LIMIT_WINDOW_MS,
    max: GLOBAL_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: true,
    skip: (req: Request) =>
      healthLimiterPaths.has(req.path.replace(/\/$/, "")) || req.method === "OPTIONS",
    message: { error: "Too many requests. Please slow down and try again." },
  })),
);


// Readiness calls may query the database and provider configuration.
app.use(
  ["/api/health", "/api/healthz/deep", "/api/healthz/ready", "/api/healthz/metrics"],
  rateLimit("readiness", {
    windowMs: 60_000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req: Request) => req.method === "OPTIONS",
    message: { error: "Too many readiness requests. Please try again later." },
  }),
);

// Limit rotating-identity credential stuffing and OTP abuse before body parsing.
app.use(
  [...AUTH_ADMISSION_PATHS],
  rateLimit("auth-admission-ip", authAdmissionOptions(boundedRuntimeInt(process.env.AUTH_ADMISSION_RATE_LIMIT_MAX, 120, 20, 10000))),
);

const BODY_LIMIT = process.env.BODY_LIMIT || "2mb";

// Never proxy large media through the API. Use /api/storage/uploads/request-url
// for direct Cloudinary/S3/GCS uploads. Keeping body limits small protects the
// API under high traffic and prevents accidental memory pressure.
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.urlencoded({ extended: true, limit: BODY_LIMIT }));

// Lightweight request firewall: blocks dangerous JSON shapes before route code.
// This protects against prototype pollution payloads and accidental huge strings
// while keeping the stack portable across Render, VPS, Cloud Run, Nginx, etc.
const MAX_STRING_FIELD_LENGTH = Number(process.env.MAX_STRING_FIELD_LENGTH || 1_200_000);
const MAX_JSON_DEPTH = Number(process.env.MAX_JSON_DEPTH || 12);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasUnsafeJson(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return true;
  if (typeof value === "string") return value.length > MAX_STRING_FIELD_LENGTH;
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasUnsafeJson(item, depth + 1));
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasUnsafeJson(child, depth + 1)) return true;
  }
  return false;
}

app.use((req: Request, res: Response, next: NextFunction) => {
  const isCallAudio = req.path.includes("/calls/") && req.path.endsWith("/audio");
  if (req.path.startsWith("/api") && !isCallAudio && hasUnsafeJson(req.body)) {
    res.status(400).json({ error: "Invalid request payload" });
    return;
  }
  next();
});

function boundedRuntimeInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.trunc(parsed))) : fallback;
}

const GEO_RATE_LIMIT_WINDOW_MS = boundedRuntimeInt(process.env.GEO_RATE_LIMIT_WINDOW_MS, 60_000, 1_000, 3_600_000);
for (const [path, configuredMax] of [
  ["/api/geo/search", process.env.GEO_SEARCH_RATE_LIMIT_MAX],
  ["/api/geo/reverse", process.env.GEO_REVERSE_RATE_LIMIT_MAX],
  ["/api/geo/directions", process.env.GEO_DIRECTIONS_RATE_LIMIT_MAX],
] as const) {
  app.use(
    path,
    rateLimit(path, {
      windowMs: GEO_RATE_LIMIT_WINDOW_MS,
      max: boundedRuntimeInt(configuredMax, 60, 1, 10_000),
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many map requests. Please wait a moment and try again." },
    }),
  );
}

app.use(
  "/api/invoices/verify",
  rateLimit("invoice-verification", {
    windowMs: 60_000,
    max: boundedRuntimeInt(process.env.INVOICE_VERIFY_RATE_LIMIT_MAX, 30, 1, 1_000),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many invoice verification attempts. Please try again later.", code: "RATE_LIMITED" },
  }),
);

app.use(
  ["/api/storage/uploads/request-url", "/api/storage/uploads/complete"],
  rateLimit("upload-ip", {
    windowMs: 60 * 60 * 1000,
    max: Number(process.env.UPLOAD_URL_RATE_LIMIT_MAX || 120),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => sensitiveAccountKey("upload-security", req),
    message: { error: "Too many upload requests. Please try again later.", code: "RATE_LIMITED" },
  }),
);

// API responses should not be cached by intermediary proxies unless a route
// explicitly opts in (for example /api/settings/public). This avoids stale user,
// booking, invoice, and broadcast data in production.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path === "/api" || req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizePhone(value: unknown): string {
  return canonicalAuthIdentity(value);
}

function normalizeEmail(value: unknown): string {
  return typeof value === "string" && value.length <= 320 ? safeString(value).toLowerCase() : "";
}

function normalizeIdentifier(value: unknown): string {
  return canonicalAuthIdentity(value);
}

function requestIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || "unknown-ip";
}

function authKey(prefix: string, identity: string, req: Request): string {
  return authIdentityQuotaKey(prefix, identity, requestIp(req));
}

function sensitiveAccountKey(prefix: string, req: Request): string {
  return signedAuthQuotaKey(prefix, verifyRequestToken(req), ipKeyGenerator(requestIp(req)), process.env.RATE_LIMIT_REDIS_HMAC_KEY || process.env.JWT_SECRET!);
}

// The general authenticated quota now follows a verified account rather than
// its replaceable bearer credential; invalid credentials share an IP bucket.
const AUTH_TOKEN_RATE_LIMIT_WINDOW_MS = boundedRuntimeInt(
  process.env.AUTH_TOKEN_RATE_LIMIT_WINDOW_MS,
  60_000,
  1_000,
  3_600_000,
);
const AUTH_TOKEN_RATE_LIMIT_MAX = boundedRuntimeInt(
  process.env.AUTH_TOKEN_RATE_LIMIT_MAX,
  360,
  10,
  100_000,
);
app.use(
  "/api",
  rateLimit("api-token", {
    windowMs: AUTH_TOKEN_RATE_LIMIT_WINDOW_MS,
    max: AUTH_TOKEN_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: true,
    skip: (req: Request) => {
      if (req.method === "OPTIONS" || healthLimiterPaths.has(req.path.replace(/\/$/, ""))) return true;
      return !/^Bearer\s+\S+$/i.test(safeString(req.headers.authorization));
    },
    keyGenerator: (req: Request) => sensitiveAccountKey("auth-token", req),
    handler: (req: Request, res: Response) => {
      logger.warn(
        { method: req.method, requestId: req.id },
        "authenticated token rate limit exceeded",
      );
      res.status(429).json({
        error: "Too many requests. Please slow down and try again.",
        code: "RATE_LIMITED",
      });
    },
  }),
);

const rateLimitConfig = (keyFn: (req: Request) => string) => ({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: Request) => req.method === "GET",
  keyGenerator: keyFn,
});

app.use(
  "/api/auth/send-otp",
  rateLimit("send-otp", {
    ...rateLimitConfig((req) =>
      authKey("send-otp", normalizePhone(req.body?.phone), req),
    ),
    message: { error: "Too many OTP requests. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/auth/verify-otp",
  rateLimit("verify-otp", {
    ...rateLimitConfig((req) =>
      authKey("verify-otp", normalizePhone(req.body?.phone), req),
    ),
    message: { error: "Too many OTP verification attempts. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/auth/email/send-otp",
  rateLimit("email-send-otp", {
    ...rateLimitConfig((req) => authKey("email-send-otp", normalizeEmail(req.body?.email), req)),
    message: { error: "Too many email OTP requests. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/auth/email/verify-otp",
  rateLimit("email-verify-otp", {
    ...rateLimitConfig((req) => authKey("email-verify-otp", normalizeEmail(req.body?.email), req)),
    message: { error: "Too many email OTP verification attempts. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/auth/email/verification/send",
  rateLimit("public-email-send", {
    ...rateLimitConfig((req) =>
      authKey("public-email-verification-send", normalizeEmail(req.body?.email), req),
    ),
    max: Number(process.env.EMAIL_PUBLIC_VERIFICATION_RATE_LIMIT_MAX || 10),
    message: {
      error: "Too many email verification requests. Please try again in 15 minutes.",
      code: "RATE_LIMITED",
    },
  }),
);

app.use(
  "/api/auth/email/verification/verify",
  rateLimit("public-email-verify", {
    ...rateLimitConfig((req) =>
      authKey("public-email-verification-verify", normalizeEmail(req.body?.email), req),
    ),
    max: Number(process.env.EMAIL_PUBLIC_VERIFICATION_VERIFY_RATE_LIMIT_MAX || 20),
    message: {
      error: "Too many email verification attempts. Please try again in 15 minutes.",
      code: "RATE_LIMITED",
    },
  }),
);

app.use(
  "/api/me/email/verification/send",
  rateLimit("account-email-send", {
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.EMAIL_VERIFICATION_RATE_LIMIT_MAX || 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many email verification requests. Please try again later." },
  }),
);

app.use(
  "/api/me/email/verification/verify",
  rateLimit("account-email-verify", {
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.EMAIL_VERIFICATION_ATTEMPT_RATE_LIMIT_MAX || 20),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many email verification attempts. Please try again later." },
  }),
);

app.use(
  "/api/me/account/email/request",
  rateLimit("email-change-send", {
    ...rateLimitConfig((req) => authKey("email-change-request", normalizeEmail(req.body?.newEmail), req)),
    max: Number(process.env.EMAIL_CHANGE_RATE_LIMIT_MAX || 10),
    message: { error: "Too many email change requests. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/me/account/email/verify",
  rateLimit("email-change-verify", {
    ...rateLimitConfig((req) => authKey("email-change-verify", normalizeEmail(req.body?.newEmail), req)),
    max: Number(process.env.EMAIL_CHANGE_VERIFY_RATE_LIMIT_MAX || 20),
    message: { error: "Too many email change verification attempts. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/me/account/step-up/request",
  rateLimit("step-up-send", {
    ...rateLimitConfig((req) => sensitiveAccountKey("account-step-up-request", req)),
    max: Number(process.env.ACCOUNT_STEP_UP_REQUEST_RATE_LIMIT_MAX || 5),
    message: { error: "Too many verification-code requests. Please try again in 15 minutes.", code: "RATE_LIMITED" },
  }),
);

app.use(
  "/api/me/account/step-up/verify",
  rateLimit("step-up-verify", {
    ...rateLimitConfig((req) => sensitiveAccountKey("account-step-up-verify", req)),
    max: Number(process.env.ACCOUNT_STEP_UP_VERIFY_RATE_LIMIT_MAX || 10),
    message: { error: "Too many verification attempts. Please try again in 15 minutes.", code: "RATE_LIMITED" },
  }),
);

for (const [path, max] of [["request", 5], ["verify", 10]] as const) {
  app.use("/api/me/account/phone/" + path, rateLimit("account-phone-" + path, {
    ...rateLimitConfig(req => sensitiveAccountKey("account-phone-" + path, req)),
    max,
    message: {error: "Too many phone-change attempts. Try again later.", code: "RATE_LIMITED"},
  }));
}

for (const accountActionPath of ["/api/me/account/deactivate", "/api/me/account/delete-request"]) {
  app.use(
    accountActionPath,
    rateLimit(accountActionPath, {
      ...rateLimitConfig((req) => sensitiveAccountKey("account-action", req)),
      max: Number(process.env.ACCOUNT_ACTION_RATE_LIMIT_MAX || 10),
      message: { error: "Too many account-action attempts. Please try again in 15 minutes.", code: "RATE_LIMITED" },
    }),
  );
}

app.use(
  "/api/refunds",
  rateLimit("refunds", {
    windowMs: 60 * 60 * 1000,
    max: Number(process.env.REFUND_REQUEST_RATE_LIMIT_MAX || 10),
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.method === "GET",
    keyGenerator: (req) => sensitiveAccountKey("refund-request", req),
    message: { error: "Too many refund requests. Please try again later.", code: "RATE_LIMITED" },
  }),
);

app.use(
  "/api/broadcast",
  rateLimit("broadcast", {
    windowMs: 15 * 60 * 1000,
    max: boundedRuntimeInt(process.env.BROADCAST_ACTION_RATE_LIMIT_MAX, 40, 1, 500),
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.method === "GET" || req.method === "OPTIONS",
    keyGenerator: (req) => sensitiveAccountKey("broadcast-action", req),
    message: { error: "Too many broadcast actions. Please wait and try again.", code: "RATE_LIMITED" },
  }),
);

app.use(
  "/api/admin/email/test",
  rateLimit("admin-email-test", {
    windowMs: 60 * 60 * 1000,
    max: Number(process.env.EMAIL_ADMIN_TEST_RATE_LIMIT_MAX || 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many test emails. Please try again later." },
  }),
);

app.use(
  "/api/auth/forgot-password/send-otp",
  rateLimit("password-reset-send", {
    ...rateLimitConfig((req) =>
      authKey("forgot-send-otp", canonicalAuthIdentity(req.body?.identifier || req.body?.phone || req.body?.email), req),
    ),
    message: { error: "Too many password reset OTP requests. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/auth/forgot-password/verify-otp",
  rateLimit("password-reset-verify", {
    ...rateLimitConfig((req) =>
      authKey("forgot-verify-otp", normalizePhone(req.body?.phone), req),
    ),
    message: { error: "Too many OTP verification attempts. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/auth/forgot-password/reset",
  rateLimit("password-reset", {
    ...rateLimitConfig((req) =>
      authKey("forgot-reset", normalizePhone(req.body?.phone), req),
    ),
    message: { error: "Too many password reset attempts. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/auth/admin-login",
  rateLimit("admin-login", {
    ...rateLimitConfig((req) => authKey("admin-login", normalizeIdentifier(req.body?.identifier), req)),
    max: 5,
    message: { error: "Too many admin login attempts. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/auth/login",
  rateLimit("login", {
    ...rateLimitConfig((req) =>
      authKey("login", normalizeIdentifier(req.body?.identifier), req),
    ),
    message: { error: "Too many login attempts. Please try again in 15 minutes." },
  }),
);

app.use(
  "/api/auth/register",
  rateLimit("registration", {
    ...rateLimitConfig((req) =>
      authKey(
        "register",
        normalizePhone(req.body?.phone) || normalizeEmail(req.body?.email),
        req,
      ),
    ),
    message: { error: "Too many registration attempts. Please try again in 15 minutes." },
  }),
);

// Compatibility discovery is intentionally independent of the database and
// maintenance toggle. Global admission, HTTPS, CORS and request tracing have
// already run. No version metadata may relax authentication or authorization.
app.get("/api/compatibility", (req, res) => {
  res.set("Cache-Control", "no-store");
  const body = buildCompatibilityResponse(req.query);
  if (!body) return res.status(400).json({ error: "Provide a valid native platform and release version.", code: "INVALID_CLIENT_VERSION" });
  return res.json(body);
});

// Never accidentally expose writes or an unreviewed version namespace.
app.use((req, res, next) => {
  if (!/^\/api\/v[0-9]+(?:\/|$)/i.test(req.path)) return next();
  res.set("Cache-Control", "no-store");
  res.status(404).json({ error: "This versioned API route is not available.", code: "API_VERSION_ROUTE_UNAVAILABLE" });
});

// Maintenance mode — cached for 60 s to avoid a DB round-trip on every request.
// Admin routes (/api/admin/*) and health checks are always allowed through.
let _maintenanceCache: { enabled: boolean; fetchedAt: number } = { enabled: false, fetchedAt: 0 };
const MAINTENANCE_TTL_MS = 60_000;

async function isMaintenanceEnabled(): Promise<boolean> {
  const now = Date.now();
  if (now - _maintenanceCache.fetchedAt < MAINTENANCE_TTL_MS) {
    return _maintenanceCache.enabled;
  }
  try {
    const settings = await getPlatformSettings();
    _maintenanceCache = { enabled: Boolean(settings.maintenanceMode), fetchedAt: now };
  } catch {
    // Fall back to cached value on DB error — never block in case of DB outage
  }
  return _maintenanceCache.enabled;
}

app.use(async (req: Request, res: Response, next: NextFunction) => {
  // Allow health checks and admin routes through regardless
  const path = req.path || "";
  const maintenanceAllowedAuthPaths = new Set([
    "/api/auth/login",
    "/api/auth/admin-login",
    "/api/auth/refresh",
    "/api/auth/logout",
  ]);
  if (
    path === "/" ||
    path.startsWith("/api/health") ||
    path.startsWith("/api/admin") ||
    maintenanceAllowedAuthPaths.has(path)
  ) {
    return next();
  }
  try {
    const enabled = await isMaintenanceEnabled();
    if (enabled) {
      res.status(503).json({
        error: "Athoo is currently under maintenance. Please try again shortly.",
        maintenanceMode: true,
      });
      return;
    }
  } catch {
    // On unexpected error, let request through
  }
  next();
});

// Health / root routes
app.get("/", (_req, res) => {
  res.send("Athoo API is running 🚀");
});

app.get("/api", (_req, res) => {
  res.json({
    status: "ok",
    message: "Athoo API is running 🚀",
  });
});

app.get("/api/health", async (_req, res) => {
  const [runtimeMapOverrides, emailStatus, pushStatus, otpDeliveryStatus] = await Promise.all([
    getRuntimeMapOverrides(),
    getRuntimeEmailConfigurationStatus(),
    getRuntimePushConfigurationStatus(),
    getOtpDeliveryConfigurationStatus(),
  ]);
  const { lastError: queueError, handlers: _handlers, ...publicQueue } = queueStats();
  res.json({
    status: "ok",
    service: "athoo-api",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    release: getReleaseIdentity(),
    queue: { ...publicQueue, lastError: queueError ? "Queue check failed" : null },
    rateLimit: getRateLimitStoreStatus(),
    nativeReadiness: {
      turnConfigured: getCallConfigurationStatus().productionReady,
      redisConfigured: Boolean(process.env.REDIS_URL),
      storageProvider: process.env.STORAGE_PROVIDER || "local/object-storage-adapter",
      push: pushStatus,
      email: emailStatus,
      maps: getMapConfigurationStatus(runtimeMapOverrides),
      storage: getStorageConfigurationStatus(),
      uploadScanner: getUploadScannerStatus(),
      otpDelivery: {
        ...otpDeliveryStatus,
        developmentResponseEnabled: process.env.NODE_ENV === "development" && process.env.ALLOW_DEV_OTP_RESPONSE === "true",
      },
    },
  });
});


// Protected responses must pass route-level authentication and authorization on every request.
// Do not cache responses before the router: bearer-token cache keys cannot enforce
// session revocation, device binding, resource ownership or current permissions.
// Short in-memory micro-cache for expensive polling/list endpoints.
// Authenticated and cookie-bearing requests bypass this cache entirely.
// This reduces duplicate mobile/admin polling pressure without locking Athoo to any provider.
type MicroCacheEntry = { statusCode: number; body: unknown; expiresAt: number };
const microCache = new Map<string, MicroCacheEntry>();
const MICRO_CACHE_TTL_MS = boundedRuntimeInt(process.env.MICRO_CACHE_TTL_MS, 2500, 0, 30_000);
let microCacheGeneration = 0;
// Only routes confirmed to be public and independent of caller identity.
const MICRO_CACHE_PATHS = [
  /^\/api\/marketing\/(banners|announcements)$/,
];

function isMicroCacheable(req: Request): boolean {
  if (!isInProcessCacheEnabled()) return false;
  if (req.method !== "GET") return false;
  if (req.headers.authorization || req.headers.cookie) return false;
  if (MICRO_CACHE_TTL_MS <= 0) return false;
  const path = req.path || "";
  return MICRO_CACHE_PATHS.some((pattern) => pattern.test(path));
}

app.use((req: Request, res: Response, next: NextFunction) => {
  if (!isMicroCacheable(req)) return next();
  // The marketing reads vary only by audience. Do not retain arbitrary queries
  // or bearer identities in the public cache namespace.
  const requestedAudience = String(req.query.audience || "customer");
  const audience = ["provider", "all"].includes(requestedAudience) ? requestedAudience : "customer";
  const key = `public:v1:${req.path}:${audience}`;
  const generation = microCacheGeneration;
  const now = Date.now();
  const hit = microCache.get(key);
  if (hit && hit.expiresAt > now) {
    res.setHeader("X-Athoo-Cache", "micro-hit");
    res.status(hit.statusCode).json(hit.body);
    return;
  }

  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (generation === microCacheGeneration && res.statusCode >= 200 && res.statusCode < 300) {
      const ttl = Math.max(1, Math.round(MICRO_CACHE_TTL_MS * (0.85 + Math.random() * 0.3)));
      microCache.set(key, { statusCode: res.statusCode, body, expiresAt: Date.now() + ttl });
      res.setHeader("X-Athoo-Cache", "micro-store");
    }
    return originalJson(body);
  }) as Response["json"];
  next();
});

// Any successful mutation invalidates the tiny process-local GET cache. The
// cache is deliberately short-lived, so a full clear is cheaper and safer than
// maintaining route-specific dependency graphs.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (isInProcessCacheEnabled() && ["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    res.once("finish", () => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        microCacheGeneration += 1;
        microCache.clear();
      }
    });
  }
  next();
});

// Main API routes
app.use("/api", router);

// Global error handler — catches any unhandled errors thrown from route handlers.
// Must be registered after all routes (Express identifies it by the 4-arg signature).
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof RateLimitStoreUnavailable) {
    if (!res.headersSent) {
      res.set("Cache-Control", "no-store");
      res.set("Retry-After", "1");
      res.status(503).json({ error: "Service is temporarily unavailable. Please try again.", code: "RATE_LIMIT_UNAVAILABLE" });
    }
    return;
  }
  if (err.message === "CORS origin denied") {
    logger.warn({ err }, "blocked CORS origin");
    if (!res.headersSent) res.status(403).json({ error: "Origin not allowed" });
    return;
  }
  if (res.headersSent) return _next(err);
  const parserError = err as Error & { type?: string; status?: number };
  if (parserError.type === "entity.too.large" && parserError.status === 413) {
    res.status(413).json({ error: "Request is too large.", code: "PAYLOAD_TOO_LARGE" });
    return;
  }
  if (parserError.type === "entity.parse.failed" && parserError.status === 400) {
    res.status(400).json({ error: "Invalid request payload.", code: "INVALID_PAYLOAD" });
    return;
  }
  logger.error({ errorType: err.name, requestId: _req.id }, "unhandled route error");
  res.status(500).json({ error: "Internal server error" });
});

export default app;
