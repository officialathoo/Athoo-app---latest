import assert from "node:assert/strict";
import test from "node:test";
import { createObjectReadGrantCache } from "../../athoo-app/services/objectReadGrant.ts";

test("simultaneous protected images share a grant within the active session", async () => {
  const cache = createObjectReadGrantCache();
  let issued = 0;
  const load = async () => ({ token: String(++issued), expiresInSeconds: 120 });
  const [first, second] = await Promise.all([cache.read(load), cache.read(load)]);
  assert.deepEqual(first, second);
  assert.equal((await cache.read(load)).token, "1");
  assert.equal(issued, 1);
  cache.reset();
  assert.equal((await cache.read(load)).token, "2");
});

test("a grant from a cleared session cannot be delivered to images", async () => {
  const cache = createObjectReadGrantCache();
  const old = Promise.withResolvers<{ token: string; expiresInSeconds: number }>();
  const pending = cache.read(() => old.promise);
  cache.reset();
  const fresh = cache.read(async () => ({ token: "new-session", expiresInSeconds: 120 }));
  old.resolve({ token: "old-session", expiresInSeconds: 120 });
  await assert.rejects(pending, /session changed/);
  assert.equal((await fresh).token, "new-session");
});

test("a grant too close to expiry is not reused", async () => {
  const cache = createObjectReadGrantCache();
  let issued = 0;
  const load = async () => ({ token: String(++issued), expiresInSeconds: 10 });
  assert.equal((await cache.read(load)).token, "1");
  assert.equal((await cache.read(load)).token, "2");
});
