import { createHmac, createHash } from "node:crypto";
import { createClient } from "@redis/client";
import expressRateLimit, { ipKeyGenerator, type Options, type Store } from "express-rate-limit";
import type { RequestHandler } from "express";
import { REDIS_TOKEN_BUCKET_LUA, privateQuotaKey, createLocalTokenBuckets, createLocalFixedWindows, isPublicFallbackRead } from "./tokenBucket";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import { logger } from "./logger";

const provider = (process.env.RATE_LIMIT_STORE || "memory").trim();
const namespace = (process.env.RATE_LIMIT_REDIS_NAMESPACE || "athoo").trim();
const globalAlgorithm = process.env.RATE_LIMIT_GLOBAL_ALGORITHM || "fixed-window";
const publicFallbackEnabled = process.env.RATE_LIMIT_PUBLIC_FALLBACK === "true";
if (!["fixed-window", "token-bucket"].includes(globalAlgorithm)) throw new Error("Invalid RATE_LIMIT_GLOBAL_ALGORITHM.");
const localMaxKeys = Number(process.env.RATE_LIMIT_LOCAL_MAX_KEYS || 10_000);
if (!Number.isInteger(localMaxKeys) || localMaxKeys < 1000 || localMaxKeys > 50_000) {
  throw new Error("RATE_LIMIT_LOCAL_MAX_KEYS must be an integer between 1000 and 50000.");
}


if (provider !== "memory" && provider !== "redis") {
  throw new Error("RATE_LIMIT_STORE must be memory or redis.");
}
if ((provider === "redis" || globalAlgorithm === "token-bucket") && !/^[a-z0-9_-]{1,48}$/i.test(namespace)) {
  throw new Error("RATE_LIMIT_REDIS_NAMESPACE must be 1–48 letters, digits, underscores or hyphens.");
}

const activeRedis = provider === "redis" ? configuredClient() : null;
const initializations: Promise<void>[] = [];
let connection: Promise<void> | undefined;

export class RateLimitStoreUnavailable extends Error {
  constructor() {
    super("Shared rate limiter unavailable");
  }
}

function configuredClient() {
  const url = process.env.RATE_LIMIT_REDIS_URL?.trim();
  const dedicatedKey = process.env.RATE_LIMIT_REDIS_HMAC_KEY?.trim();
  const key = dedicatedKey || process.env.JWT_SECRET;
  if (!url || !key) throw new Error("Redis rate limiting requires a connection URL and a signing key.");
  if (dedicatedKey && Buffer.byteLength(dedicatedKey) < 32) {
    throw new Error("RATE_LIMIT_REDIS_HMAC_KEY must contain at least 32 bytes.");
  }
  if (process.env.RATE_LIMIT_REDIS_REQUIRE_TLS === "true" && !url.startsWith("rediss://")) {
    throw new Error("Redis rate limiting requires a TLS connection.");
  }
  try {
    let previouslyConnected = false;
    const client = createClient({
      url,
      disableOfflineQueue: true,
      commandsQueueMaxLength: 256,
      socket: {
        connectTimeout: 2_000,
        reconnectStrategy(retries) {
          if (!previouslyConnected && retries >= 2) return false;
          return Math.min(250 * (retries + 1), 2_000);
        },
      },
    });
    client.on("ready", () => { previouslyConnected = true; });
    client.on("end", () => logger.warn("Shared rate limiter connection ended"));
    // Required by node-redis. The HTTP error and readiness check expose the
    // outage without logging the connection URI or credentials.
    client.on("error", () => {});
    return { client, key };
  } catch {
    throw new Error("RATE_LIMIT_REDIS_URL must be a valid Redis connection URL.");
  }
}

function connect() {
  if (!activeRedis) return Promise.resolve();
  connection ??= activeRedis.client.connect().then(() => undefined, () => {
    throw new RateLimitStoreUnavailable();
  });
  return connection;
}

class PrivateRedisStore extends RedisStore {
  override init(options: Options) {
    const initialization = super.init(options);
    initializations.push(initialization);
    return initialization;
  }

  override prefixKey(key: string) {
    const digest = createHmac("sha256", activeRedis!.key)
      .update("athoo-rate-limit-v1\0")
      .update(key)
      .digest("base64url");
    return super.prefixKey(digest);
  }
}

const bucketScriptSha = createHash("sha1").update(REDIS_TOKEN_BUCKET_LUA).digest("hex");
async function redisCommand(args: string[]) {
  await connect();
  if (!activeRedis?.client.isReady) throw new RateLimitStoreUnavailable();
  return activeRedis.client.sendCommand<RedisReply>(args, { abortSignal: AbortSignal.timeout(500), rejectInFlight: true });
}
async function loadBucketScript() {
  const loaded = await redisCommand(["SCRIPT", "LOAD", REDIS_TOKEN_BUCKET_LUA]);
  if (loaded !== bucketScriptSha) throw new RateLimitStoreUnavailable();
}
let scriptInitialization: Promise<void> | undefined;
class AtomicBucketStore implements Store {
  readonly localKeys = false;
  readonly prefix: string;
  constructor(private readonly scope: string, private readonly capacity: number, private readonly windowMs: number) {
    this.prefix = `rl:${namespace}:public-platform:v2:${scope}:`;
    scriptInitialization ??= loadBucketScript();
    if (!initializations.includes(scriptInitialization)) initializations.push(scriptInitialization);
  }
  async increment(identity: string) {
    try {
      const key = privateQuotaKey(namespace, this.scope, identity, activeRedis!.key);
      const args = ["EVALSHA", bucketScriptSha, "1", key, String(this.capacity), String(this.windowMs)];
      let result: RedisReply;
      try { result = await redisCommand(args); }
      catch (error) {
        // A restarted Redis process may forget loaded scripts. NOSCRIPT means
        // nothing was executed, so this one retry cannot double-charge tokens.
        if (!(error instanceof Error) || !error.message.startsWith("NOSCRIPT")) throw error;
        await loadBucketScript();
        result = await redisCommand(args);
      }
      if (!Array.isArray(result) || result.length !== 3 || !result.every(Number.isFinite)) throw new RateLimitStoreUnavailable();
      const [allowed, remaining, wait] = result.map(Number);
      if ((allowed !== 0 && allowed !== 1) || remaining! < 0 || remaining! > this.capacity || wait! < 1) throw new RateLimitStoreUnavailable();
      return { totalHits: allowed === 1 ? Math.max(1, this.capacity - remaining!) : this.capacity + 1, resetTime: new Date(Date.now() + wait!) };
    } catch { throw new RateLimitStoreUnavailable(); }
  }
  // These global budgets never refund successful or failed requests.
  decrement() {}
  async resetKey(identity: string) {
    await redisCommand(["DEL", privateQuotaKey(namespace, this.scope, identity, activeRedis!.key)]);
  }
}

/** Current single-instance deployments have a true bounded token bucket
 * without requiring Redis. It resets on process restart and is not a shared
 * limiter; keep credential/account lockouts in the durable database. */
class LocalBucketStore implements Store {
  readonly localKeys = true;
  readonly prefix: string;
  private readonly buckets: ReturnType<typeof createLocalTokenBuckets>;
  private readonly key: string;
  constructor(private readonly scope: string, private readonly capacity: number, windowMs: number) {
    this.prefix = `rl:${namespace}:public-platform:v2:${scope}:`;
    this.key = process.env.RATE_LIMIT_REDIS_HMAC_KEY?.trim() || process.env.JWT_SECRET || "";
    if (!this.key) throw new Error("Token bucket requires a quota signing key.");
    this.buckets = createLocalTokenBuckets(capacity, windowMs, localMaxKeys);
  }
  increment(identity: string) {
    const result = this.buckets.consume(privateQuotaKey(namespace, this.scope, identity, this.key));
    return {
      totalHits: result.allowed ? Math.max(1, this.capacity - result.remaining) : this.capacity + 1,
      resetTime: new Date(Date.now() + result.retryAfterMs),
    };
  }
  decrement() {}
  resetKey(identity: string) {
    this.buckets.reset(privateQuotaKey(namespace, this.scope, identity, this.key));
  }
}

// Preserve the leads form's five-per-ten-minute contract with bounded local
// state; when Redis is configured the existing private shared store is used.
class LocalFixedWindowStore implements Store {
  readonly localKeys = true;
  readonly prefix: string;
  private readonly windows: ReturnType<typeof createLocalFixedWindows>;
  private readonly key: string;
  constructor(private readonly scope: string, capacity: number, windowMs: number) {
    this.prefix = `rl:${namespace}:public-platform:v2:${scope}:`;
    this.key = process.env.RATE_LIMIT_REDIS_HMAC_KEY?.trim() || process.env.JWT_SECRET || "";
    if (!this.key) throw new Error("Fixed window requires a quota signing key.");
    this.windows = createLocalFixedWindows(capacity, windowMs, localMaxKeys);
  }
  increment(identity: string) {
    const result = this.windows.consume(privateQuotaKey(namespace, this.scope, identity, this.key));
    return { totalHits: result.totalHits, resetTime: new Date(Date.now() + result.retryAfterMs) };
  }
  decrement() {}
  resetKey(identity: string) { this.windows.reset(privateQuotaKey(namespace, this.scope, identity, this.key)); }
}

export function rateLimit(scope: string, options: Partial<Options>) {
  const useBucket = globalAlgorithm === "token-bucket" && (scope === "api-ip" || scope === "api-token");
  if (useBucket) {
    const capacity = options.limit ?? options.max;
    const windowMs = options.windowMs;
    if (typeof capacity !== "number" || !Number.isSafeInteger(capacity) || capacity < 1 || !Number.isSafeInteger(windowMs) || windowMs! < 1 || options.skipFailedRequests || options.skipSuccessfulRequests) {
      throw new Error("Global token bucket requires a static positive budget and window.");
    }
    const store = activeRedis ? new AtomicBucketStore(scope, capacity, windowMs!) : new LocalBucketStore(scope, capacity, windowMs!);
    return expressRateLimit({ ...options, store, passOnStoreError: false });
  }
  if (!activeRedis && scope === "public-leads") {
    const capacity = options.limit ?? options.max;
    const windowMs = options.windowMs;
    if (typeof capacity !== "number" || !Number.isSafeInteger(capacity) || capacity < 1 || !Number.isSafeInteger(windowMs) || windowMs! < 1 || options.skipFailedRequests || options.skipSuccessfulRequests) {
      throw new Error("Public leads requires a static positive budget and window.");
    }
    return expressRateLimit({ ...options, store: new LocalFixedWindowStore(scope, capacity, windowMs!), passOnStoreError: false });
  }
  if (!activeRedis) return expressRateLimit(options);
  const store = new PrivateRedisStore({
    prefix: `rl:${namespace}:${scope}:`,
    sendCommand: async (...args: string[]) => {
      try { return await redisCommand(args); }
      catch { throw new RateLimitStoreUnavailable(); }
    },
  });
  return expressRateLimit({ ...options, store, passOnStoreError: false });
}

// Only a small, explicit set of anonymous public GETs may use the local outage
// allowance. Authenticated reads, writes, billing and auth never bypass Redis.
export function rateLimitPublicFallback(strict: RequestHandler): RequestHandler {
  if (!activeRedis || !publicFallbackEnabled) return strict;
  const processBudget = createLocalTokenBuckets(120, 60_000, 1);
  const ipBudget = createLocalTokenBuckets(20, 60_000, 2048);
  let retryRedisAt = 0;
  return (req, res, next) => {
    const permitted = isPublicFallbackRead(req.method, req.path, req.headers.authorization, req.headers.cookie);
    if (!permitted) { void strict(req, res, next); return; }
    const fallback = () => {
      const global = processBudget.consume("public");
      const client = global.allowed ? ipBudget.consume(ipKeyGenerator(req.ip || req.socket.remoteAddress || "unknown")) : global;
      const wait = Math.max(1, Math.ceil(client.retryAfterMs / 1000));
      res.set("RateLimit-Limit", "20");
      res.set("RateLimit-Remaining", String(global.allowed ? Math.min(global.remaining, client.remaining) : 0));
      res.set("RateLimit-Reset", String(wait));
      res.set("X-Athoo-RateLimit-Mode", "public-fallback");
      if (global.allowed && client.allowed) { next(); return; }
      res.set("Retry-After", String(wait));
      res.status(429).json({ error: "Too many requests. Please try again shortly.", code: "RATE_LIMITED" });
    };
    if (performance.now() < retryRedisAt) { fallback(); return; }
    void strict(req, res, (error?: unknown) => {
      if (error instanceof RateLimitStoreUnavailable) {
        retryRedisAt = performance.now() + 1_000;
        fallback();
      } else next(error);
    });
  };
}

export async function startRateLimitStore() {
  await Promise.all([connect(), ...initializations]);
  initializations.length = 0;
}

export function stopRateLimitStore() {
  if (activeRedis?.client.isOpen) activeRedis.client.destroy();
}

export function getRateLimitStoreStatus() {
  return {
    provider,
    ready: activeRedis ? activeRedis.client.isReady : true,
    sharedAcrossInstances: activeRedis !== null,
    globalAlgorithm,
    publicFallbackEnabled: activeRedis !== null && publicFallbackEnabled,
    localMaxKeys: !activeRedis && globalAlgorithm === "token-bucket" ? localMaxKeys : null,
  };
}
