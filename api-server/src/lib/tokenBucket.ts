import { createHmac } from "node:crypto";

// The time source and update are inside Redis so concurrent API processes use
// one atomic budget. No client timestamps, raw identities or unbounded logs.
export const REDIS_TOKEN_BUCKET_LUA = `
local capacity = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local state = redis.call('HMGET', KEYS[1], 'tokens', 'updated')
local tokens = tonumber(state[1]) or capacity
local updated = tonumber(state[2]) or now
local elapsed = math.max(0, now - updated)
tokens = math.min(capacity, tokens + elapsed * capacity / window)
local allowed = 0
if tokens >= 1 then tokens = tokens - 1; allowed = 1 end
local wait = math.ceil((capacity - tokens) * window / capacity)
if allowed == 0 then wait = math.ceil((1 - tokens) * window / capacity) end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'updated', tostring(now))
redis.call('PEXPIRE', KEYS[1], math.ceil(window * 2))
return {allowed, math.floor(tokens), math.max(1, wait)}
`;

export function privateQuotaKey(namespace: string, scope: string, identity: string, secret: string): string {
  const digest = createHmac("sha256", secret).update(JSON.stringify(["athoo-rate-limit-v2", namespace, scope, identity])).digest("base64url");
  return `rl:${namespace}:public-platform:v2:${scope}:${digest}`;
}

/** Bounded local token buckets. Unknown identities fail closed when the cap
 * is full; eviction never gives an active attacker fresh quota. */
export function createLocalTokenBuckets(capacity: number, windowMs: number, maxKeys: number, now = () => performance.now()) {
  const entries = new Map<string, { tokens: number; updated: number }>();
  return {
    consume(key: string) {
      const time = now();
      let state = entries.get(key);
      if (!state && entries.size >= maxKeys) {
        // Entries are maintained in last-use order. At capacity, examine only
        // the expired prefix, not the whole map for every attacker-supplied key.
        for (const [id, entry] of entries) {
          if (time - entry.updated < windowMs * 2) break;
          entries.delete(id);
          if (entries.size < maxKeys) break;
        }
        if (entries.size >= maxKeys) return { allowed: false, remaining: 0, retryAfterMs: windowMs };
      }
      const tokens = state ? Math.min(capacity, state.tokens + Math.max(0, time - state.updated) * capacity / windowMs) : capacity;
      const allowed = tokens >= 1;
      const next = allowed ? tokens - 1 : tokens;
      // Move a touched bucket to the newest position without discarding state.
      if (state) entries.delete(key);
      entries.set(key, { tokens: next, updated: time });
      return { allowed, remaining: Math.floor(next), retryAfterMs: Math.max(1, Math.ceil((allowed ? capacity - next : 1 - next) * windowMs / capacity)) };
    },
    reset: (key: string) => { entries.delete(key); },
    size: () => entries.size,
  };
}

const PUBLIC_OUTAGE_PATHS = new Set(["/categories", "/marketing/banners", "/marketing/announcements", "/compatibility"]);
export function isPublicFallbackRead(method: string, path: string, authorization: unknown, cookie: unknown): boolean {
  return method === "GET" && !authorization && !cookie && PUBLIC_OUTAGE_PATHS.has(path.replace(/\/$/, ""));
}

// Fixed-window budget for low-volume public write forms. Expired entries are
// removed from the oldest end; a full table never grants an attacker new quota.
export function createLocalFixedWindows(capacity: number, windowMs: number, maxKeys: number, now = () => performance.now()) {
  const entries = new Map<string, { hits: number; expires: number }>();
  return {
    consume(key: string) {
      const time = now();
      let entry = entries.get(key);
      if (entry && entry.expires <= time) { entries.delete(key); entry = undefined; }
      if (!entry) {
        for (const [id, state] of entries) {
          if (state.expires > time) break;
          entries.delete(id);
          if (entries.size < maxKeys) break;
        }
        if (entries.size >= maxKeys) return { totalHits: capacity + 1, retryAfterMs: Math.max(1, Math.ceil(entries.values().next().value!.expires - time)) };
        entry = { hits: 0, expires: time + windowMs };
        entries.set(key, entry);
      }
      entry.hits = Math.min(capacity + 1, entry.hits + 1);
      return { totalHits: entry.hits, retryAfterMs: Math.max(1, Math.ceil(entry.expires - time)) };
    },
    reset: (key: string) => { entries.delete(key); },
    size: () => entries.size,
  };
}
