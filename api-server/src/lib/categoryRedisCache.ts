import { createClient } from "@redis/client";
import { createSignedPublicReadCache } from "./signedPublicCache";

const enabled = process.env.PUBLIC_CATEGORY_CACHE_PROVIDER === "redis";
const url = process.env.PUBLIC_CATEGORY_REDIS_URL?.trim() ?? "";
const secret = process.env.PUBLIC_CATEGORY_REDIS_HMAC_KEY?.trim() ?? "";
const environment = (process.env.DEPLOYMENT_ENVIRONMENT || process.env.NODE_ENV || "development").toLowerCase();
const requiresTls = ["production", "staging"].includes(process.env.NODE_ENV || "");
let client: ReturnType<typeof createClient> | undefined;
let reconnectAfter = 0;

function clientForCache() {
  if (!enabled) return null;
  if (!url || Buffer.byteLength(secret) < 32 || (!/^rediss:\/\//.test(url) && requiresTls)) {
    throw new Error("Public category Redis cache requires a TLS URL and a dedicated signing key.");
  }
  if (client?.isReady) return client;
  if (!client?.isOpen && performance.now() >= reconnectAfter) {
    client = createClient({
      url,
      disableOfflineQueue: true,
      commandsQueueMaxLength: 128,
      socket: { connectTimeout: 500, reconnectStrategy: false },
    });
    client.on("error", () => {});
    void client.connect().catch(() => { reconnectAfter = performance.now() + 1000; });
  }
  return client;
}

export function createCategoryRedisCache<T>(load: () => Promise<T>, ttlMs: number) {
  if (!enabled) return null;
  // Validate at startup, without attempting a network connection until needed.
  if (!url || Buffer.byteLength(secret) < 32 || (requiresTls && !url.startsWith("rediss://"))) {
    throw new Error("Invalid public category Redis cache configuration.");
  }
  return createSignedPublicReadCache({
    environment, entity: "categories", secret, ttlMs, load,
    async command(args) {
      const connection = clientForCache();
      if (!connection?.isReady) throw new Error("Public cache unavailable");
      return connection.sendCommand(args, { abortSignal: AbortSignal.timeout(60), rejectInFlight: true });
    },
  });
}

export function stopCategoryRedisCache() {
  if (client?.isOpen) client.destroy();
}
