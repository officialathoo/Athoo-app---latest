import { createHmac } from "node:crypto";
import { createClient } from "@redis/client";
import expressRateLimit, { type Options } from "express-rate-limit";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import { logger } from "./logger";

const provider = (process.env.RATE_LIMIT_STORE || "memory").trim();
const namespace = (process.env.RATE_LIMIT_REDIS_NAMESPACE || "athoo").trim();

if (provider !== "memory" && provider !== "redis") {
  throw new Error("RATE_LIMIT_STORE must be memory or redis.");
}
if (provider === "redis" && !/^[a-z0-9_-]{1,48}$/i.test(namespace)) {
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
  const key = process.env.JWT_SECRET;
  if (!url || !key) throw new Error("Redis rate limiting requires RATE_LIMIT_REDIS_URL and JWT_SECRET.");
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

export function rateLimit(scope: string, options: Partial<Options>) {
  if (!activeRedis) return expressRateLimit(options);
  const { client } = activeRedis;
  const store = new PrivateRedisStore({
    prefix: `rl:${namespace}:${scope}:`,
    sendCommand: async (...args: string[]) => {
      await connect();
      if (!client.isReady) throw new RateLimitStoreUnavailable();
      try {
        return await client.sendCommand<RedisReply>(args, {
          abortSignal: AbortSignal.timeout(500),
          rejectInFlight: true,
        });
      } catch {
        throw new RateLimitStoreUnavailable();
      }
    },
  });
  return expressRateLimit({ ...options, store, passOnStoreError: false });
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
  };
}
