import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_WIRE_BYTES = Math.ceil(MAX_PAYLOAD_BYTES * 4 / 3) + 100;
const SAFE_SEGMENT = /^[a-z0-9_-]{1,48}$/;

export function signedPublicCacheKey(environment: string, entity: string, secret: string): string {
  if (!SAFE_SEGMENT.test(environment) || !SAFE_SEGMENT.test(entity) || Buffer.byteLength(secret) < 32) {
    throw new Error("Invalid public cache namespace or signing key.");
  }
  const namespace = `cache:${environment}:public-platform:v1:${entity}`;
  const signature = createHmac("sha256", secret).update("athoo-cache-key-v1\0").update(namespace).digest("base64url");
  return `${namespace}:${signature}`;
}

function payloadSignature(secret: string, key: string, generation: string, encoded: string): Buffer {
  return createHmac("sha256", secret).update("athoo-cache-value-v1\0").update(key).update("\0").update(generation).update("\0").update(encoded).digest();
}

export function encodeCacheValue(secret: string, key: string, generation: string, value: unknown): string | null {
  try {
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    if (payload.length > MAX_PAYLOAD_BYTES) return null;
    const encoded = payload.toString("base64url");
    return `${payloadSignature(secret, key, generation, encoded).toString("base64url")}.${encoded}`;
  } catch { return null; }
}

export function decodeCacheValue<T>(secret: string, key: string, generation: string, wire: string): T | null {
  if (wire.length > MAX_WIRE_BYTES) return null;
  const match = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]+)$/.exec(wire);
  if (!match) return null;
  const supplied = Buffer.from(match[1]!, "base64url");
  const expected = payloadSignature(secret, key, generation, match[2]!);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  // Never parse a payload before authenticating its exact encoded bytes.
  try { return JSON.parse(Buffer.from(match[2]!, "base64url").toString("utf8")) as T; } catch { return null; }
}

export const CACHE_COMPARE_AND_STORE = `
local generation = redis.call('GET', KEYS[1]) or '0'
if generation ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 1
`;
export const CACHE_INVALIDATE = `
redis.call('SET', KEYS[1], ARGV[1])
redis.call('DEL', KEYS[2])
return 1
`;

export type PublicCacheCommand = (args: string[]) => Promise<unknown>;
type ReadResult<T> = { value: T; state: "hit" | "store" | "coalesced" | "bypass" };

export function createSignedPublicReadCache<T>(options: {
  environment: string;
  entity: string;
  secret: string;
  ttlMs: number;
  load: () => Promise<T>;
  command: PublicCacheCommand;
}) {
  const key = signedPublicCacheKey(options.environment, options.entity, options.secret);
  const generationKey = `${key}:generation`;
  const dataKey = `${key}:value`;
  let active: Promise<ReadResult<T>> | undefined;
  let circuitUntil = 0;
  let epoch = 0;

  async function readFromStore(generationAtStart: number): Promise<ReadResult<T>> {
    if (options.ttlMs <= 0 || performance.now() < circuitUntil) return { value: await options.load(), state: "bypass" };
    let generation = "0";
    try {
      const response = await options.command(["MGET", generationKey, dataKey]);
      if (!Array.isArray(response) || response.length !== 2) throw new Error("Invalid cache reply");
      const [rawGeneration, rawValue] = response;
      if (rawGeneration != null && (typeof rawGeneration !== "string" || !/^[a-zA-Z0-9-]{1,36}$/.test(rawGeneration))) throw new Error("Invalid cache generation");
      generation = rawGeneration ?? "0";
      if (typeof rawValue === "string") {
        const cached = decodeCacheValue<T>(options.secret, key, generation, rawValue);
        if (cached !== null) return { value: cached, state: "hit" };
      }
    } catch {
      circuitUntil = performance.now() + 1000;
      return { value: await options.load(), state: "bypass" };
    }
    const value = await options.load();
    if (epoch !== generationAtStart) return { value, state: "bypass" };
    const encoded = encodeCacheValue(options.secret, key, generation, value);
    if (encoded === null) return { value, state: "bypass" };
    try {
      const ttl = Math.max(1, Math.round(options.ttlMs * (0.85 + Math.random() * 0.3)));
      const stored = await options.command(["EVAL", CACHE_COMPARE_AND_STORE, "2", generationKey, dataKey, generation, encoded, String(ttl)]);
      return { value, state: stored === 1 ? "store" : "bypass" };
    } catch {
      circuitUntil = performance.now() + 1000;
      return { value, state: "bypass" };
    }
  }

  return {
    async read(): Promise<ReadResult<T>> {
      if (active) return { value: (await active).value, state: "coalesced" };
      const request = readFromStore(epoch);
      active = request;
      try { return await request; }
      finally { if (active === request) active = undefined; }
    },
    async invalidate(): Promise<void> {
      epoch += 1;
      active = undefined;
      try {
        await options.command(["EVAL", CACHE_INVALIDATE, "2", generationKey, dataKey, randomUUID()]);
      } catch {
        // Cache only public data and bound remote staleness by its short TTL.
        // Never make a committed business mutation fail due to cache availability.
        circuitUntil = performance.now() + 1000;
      }
    },
  };
}
