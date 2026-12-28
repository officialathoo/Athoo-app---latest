import assert from "node:assert/strict";
import test from "node:test";
import { CACHE_COMPARE_AND_STORE, CACHE_INVALIDATE, createSignedPublicReadCache, decodeCacheValue, encodeCacheValue, signedPublicCacheKey } from "../src/lib/signedPublicCache.ts";

const secret = "synthetic-scoped-cache-key-with-32-bytes";
const environment = "test";
const entity = "categories";

test("cache keys and authenticated values cannot be moved across namespaces or generations", () => {
  const key = signedPublicCacheKey(environment, entity, secret);
  const another = signedPublicCacheKey("production", entity, secret);
  assert.notEqual(key, another);
  assert.throws(() => signedPublicCacheKey("test:other", entity, secret));
  const payload = [{ name: "Electrical" }];
  const wire = encodeCacheValue(secret, key, "0", payload)!;
  assert.deepEqual(decodeCacheValue(secret, key, "0", wire), payload);
  assert.equal(decodeCacheValue(secret, another, "0", wire), null);
  assert.equal(decodeCacheValue(secret, key, "1", wire), null);
  assert.equal(decodeCacheValue(secret, key, "0", wire + "x"), null);
  assert.equal(encodeCacheValue(secret, key, "0", "x".repeat(270_000)), null);
});

function store() {
  const data = new Map<string, string>();
  let available = true;
  let callsToRedis = 0;
  const command = async (args: string[]) => {
    callsToRedis++;
    if (!available) throw new Error("unavailable");
    if (args[0] === "MGET") return [data.get(args[1]!) ?? null, data.get(args[2]!) ?? null];
    if (args[1] === CACHE_COMPARE_AND_STORE) {
      if ((data.get(args[3]!) ?? "0") !== args[5]) return 0;
      data.set(args[4]!, args[6]!);
      assert.ok(Number(args[7]) >= 850 && Number(args[7]) <= 1150);
      return 1;
    }
    assert.equal(args[1], CACHE_INVALIDATE);
    data.set(args[3]!, args[5]!);
    data.delete(args[4]!);
    return 1;
  };
  return { data, command, disable: () => { available = false; }, calls: () => callsToRedis };
}

test("concurrent reads coalesce and a second process observes the shared value", async () => {
  const redis = store();
  let loads = 0;
  const options = { environment, entity, secret, ttlMs: 1000, command: redis.command, load: async () => ++loads };
  const a = createSignedPublicReadCache(options);
  const b = createSignedPublicReadCache(options);
  const first = await Promise.all(Array.from({ length: 20 }, () => a.read()));
  assert.equal(loads, 1);
  assert.equal(first.filter(x => x.state === "coalesced").length, 19);
  assert.deepEqual(await b.read(), { value: 1, state: "hit" });
  await b.invalidate();
  assert.deepEqual(await a.read(), { value: 2, state: "store" });
});

test("invalidation by another process prevents an older in-flight load from refilling", async () => {
  const redis = store();
  const deferred = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const options = { environment, entity, secret, ttlMs: 1000, command: redis.command };
  const a = createSignedPublicReadCache({ ...options, load: async () => { started.resolve(); return deferred.promise; } });
  const b = createSignedPublicReadCache({ ...options, load: async () => "new" });
  const pending = a.read();
  await started.promise;
  await b.invalidate();
  assert.equal((await b.read()).value, "new");
  deferred.resolve("old");
  assert.deepEqual(await pending, { value: "old", state: "bypass" });
  assert.deepEqual(await a.read(), { value: "new", state: "hit" });
});

test("Redis failure bypasses only this public cache and opens a bounded circuit", async () => {
  const redis = store();
  redis.disable();
  let loads = 0;
  const cache = createSignedPublicReadCache({ environment, entity, secret, ttlMs: 1000, command: redis.command, load: async () => ++loads });
  assert.equal((await cache.read()).state, "bypass");
  assert.equal((await cache.read()).state, "bypass");
  assert.equal(redis.calls(), 1);
  await cache.invalidate();
});
