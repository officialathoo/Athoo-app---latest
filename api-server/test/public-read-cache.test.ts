import test from "node:test";
import assert from "node:assert/strict";
import { createPublicReadCache } from "../src/lib/publicReadCache.ts";

test("one public read fills the cache for concurrent callers", async () => {
  let calls = 0;
  const cache = createPublicReadCache(async () => ++calls, 5000);
  const responses = await Promise.all(Array.from({ length: 12 }, () => cache.read(true)));
  assert.deepEqual(responses.map(({ value }) => value), Array(12).fill(1));
  assert.equal(responses.filter(({ state }) => state === "coalesced").length, 11);
  assert.deepEqual(await cache.read(true), { value: 1, state: "hit" });
  assert.deepEqual(await cache.read(false), { value: 2, state: "bypass" });
});

test("invalidating while an old read is pending prevents stale refill", async () => {
  let calls = 0;
  const old = Promise.withResolvers<string>();
  const cache = createPublicReadCache(async () => ++calls === 1 ? old.promise : "current", 5000);
  const pending = cache.read(true);
  cache.invalidate();
  assert.deepEqual(await cache.read(true), { value: "current", state: "store" });
  old.resolve("previous");
  assert.equal((await pending).value, "previous");
  assert.deepEqual(await cache.read(true), { value: "current", state: "hit" });
});

test("failed fills and disabled TTL do not persist", async () => {
  let calls = 0;
  const load = async () => {
    if (++calls === 1) throw new Error("read failed");
    return calls;
  };
  const cache = createPublicReadCache(load, 5000);
  await assert.rejects(cache.read(true), /read failed/);
  assert.equal((await cache.read(true)).value, 2);
  assert.equal((await createPublicReadCache(load, 0).read(true)).state, "bypass");
});
