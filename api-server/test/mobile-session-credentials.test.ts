import test from "node:test";
import assert from "node:assert/strict";
import { createSessionCredentials } from "../../athoo-app/services/sessionCredentials.ts";
import { readRepo } from "./helpers/repo.ts";

const tokenKey = "athoo_token", refreshKey = "athoo_refresh_token", profileKey = "athoo_session_user_cache";
const changed = { code: "SESSION_CHANGED" };
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
function fixture(initial: Record<string, string> = {}) {
  const disk = new Map(Object.entries(initial));
  let remember: string | null = initial[tokenKey] ? "true" : null;
  let boundaries = 0;
  const storage = {
    get: async (key: string) => disk.get(key) ?? null,
    set: async (key: string, value: string) => { disk.set(key, value); },
    remove: async (key: string) => { disk.delete(key); },
    getRemember: async () => remember,
    setRemember: async (v: boolean) => { remember = String(v); },
    removeRemember: async () => { remember = null; },
  };
  const owner = createSessionCredentials(storage, () => { boundaries++; });
  return { disk, storage, owner, remember: () => remember, boundaries: () => boundaries };
}
const renewed = (token: string, refreshToken: string) => ({ status: "renewed" as const, token, refreshToken });

test("late SecureStore legacy migration is ordered before logout and cannot repopulate access memory", async () => {
  const { disk, storage, owner } = fixture({ token: "old-legacy", [refreshKey]: "old-refresh", [profileKey]: "old-profile" });
  const started = deferred<void>(), resume = deferred<void>();
  const get = storage.get;
  storage.get = async key => {
    const value = await get(key);
    if (key === "token" && value) {
      started.resolve(); await resume.promise;
      // Model the native migration that can write after the read resolves.
      disk.set("token", value);
    }
    return value;
  };
  const read = owner.getToken();
  await started.promise;
  const clear = owner.clear();
  assert.equal(await owner.getToken(), null);
  assert.equal(await owner.getRefreshToken(), null);
  resume.resolve();
  assert.equal(await read, null);
  assert.equal(await clear, "old-legacy");
  assert.equal(disk.size, 0);
  assert.equal(await owner.getToken(), null);
});

test("new account does not join the old refresh and old finally cannot remove new single-flight", async () => {
  const { owner, disk } = fixture();
  const old = await owner.replace(0, "old-access", "old-refresh", true);
  const started = deferred<void>(), oldReply = deferred<ReturnType<typeof renewed>>();
  const request = owner.refreshOnce(old, async r => { assert.equal(r, "old-refresh"); started.resolve(); return oldReply.promise; });
  const ignored = assert.rejects(request, changed);
  await started.promise;
  const clear = owner.clear(old);
  const current = await owner.replace(owner.getGeneration(), "new-access", "new-refresh", true);
  assert.equal(await clear, "old-access");
  const nextStarted = deferred<void>(), nextReply = deferred<ReturnType<typeof renewed>>();
  let calls = 0;
  const exchange = async (r: string) => { calls++; assert.equal(r, "new-refresh"); nextStarted.resolve(); return nextReply.promise; };
  const next = owner.refreshOnce(current, exchange);
  await nextStarted.promise;
  oldReply.resolve(renewed("stale-access", "stale-refresh"));
  await ignored;
  assert.equal(owner.refreshOnce(current, exchange), next);
  assert.equal(calls, 1);
  assert.equal(await owner.getToken(), "new-access");
  nextReply.resolve(renewed("new-access-2", "new-refresh-2"));
  assert.deepEqual(await next, { status: "renewed", token: "new-access-2" });
  assert.equal(disk.get(tokenKey), "new-access-2");
  assert.equal(disk.get(refreshKey), "new-refresh-2");
});

test("logout during a slow paired rotation clears both credentials and the next install wins", async () => {
  const { owner, disk, storage } = fixture();
  const scope = await owner.replace(0, "a", "r", true);
  const entered = deferred<void>(), release = deferred<void>();
  const set = storage.set;
  storage.set = async (key, value) => {
    if (key === tokenKey && value === "rotated-a") { entered.resolve(); await release.promise; }
    await set(key, value);
  };
  const pending = owner.refreshOnce(scope, async () => renewed("rotated-a", "rotated-r"));
  const rejected = assert.rejects(pending, changed);
  await entered.promise;
  const clear = owner.clear(scope);
  const next = owner.replace(owner.getGeneration(), "b", "s", true);
  release.resolve();
  await rejected;
  assert.equal(await clear, "rotated-a");
  await next;
  assert.equal(disk.get(tokenKey), "b");
  assert.equal(disk.get(refreshKey), "s");
  assert.equal(await owner.getToken(), "b");
});

test("memory-only sign in removes legacy access, refresh and previous profile values", async () => {
  const { owner, disk, remember } = fixture({ token: "legacy", authToken: "legacy-2", [refreshKey]: "old", [profileKey]: "private-profile" });
  const scope = await owner.replace(0, "live-only", "refresh-only", false);
  assert.equal(await owner.getToken(), "live-only");
  assert.equal(await owner.getRefreshToken(), "refresh-only");
  assert.equal(remember(), "false");
  assert.equal(disk.size, 0);
  await owner.refreshOnce(scope, async () => renewed("live-rotated", "refresh-rotated"));
  assert.equal(disk.size, 0);
  assert.equal(await owner.getToken(), "live-rotated");
  await owner.clear(scope);
  assert.equal(remember(), null);
  assert.equal(await owner.getRefreshToken(), null);
});

test("100 simultaneous expired requests rotate once and delayed 401s reuse the new access token", async () => {
  const { owner, disk } = fixture();
  const scope = await owner.replace(0, "old", "r1", true);
  const reply = deferred<ReturnType<typeof renewed>>();
  let calls = 0;
  const exchange = async (token: string) => { assert.equal(token, "r1"); calls++; return reply.promise; };
  const requests = Array.from({length: 100}, () => owner.refreshOnce(scope, exchange, "old"));
  reply.resolve(renewed("fresh", "r2"));
  assert.ok((await Promise.all(requests)).every(r => r.status === "renewed" && r.token === "fresh"));
  const delayed = await Promise.all(Array.from({length: 100}, () => owner.refreshOnce(scope, exchange, "old")));
  assert.ok(delayed.every(r => r.token === "fresh"));
  assert.equal(calls, 1);
  assert.equal(disk.get(refreshKey), "r2");
});

test("role access replacement and biometric remember preserve the newest rotated refresh pair", async () => {
  const { owner, disk, remember } = fixture();
  const scope = await owner.replace(0, "a1", "r1", false);
  const started = deferred<void>(), reply = deferred<ReturnType<typeof renewed>>();
  const refresh = owner.refreshOnce(scope, async () => { started.resolve(); return reply.promise; });
  await started.promise;
  await owner.replaceRoleAccess(scope, "role-a2");
  assert.equal(await owner.rememberCurrent(scope), true);
  reply.resolve(renewed("old-role-from-refresh", "r2"));
  assert.equal((await refresh).token, "role-a2");
  assert.equal(disk.get(tokenKey), "role-a2");
  assert.equal(disk.get(refreshKey), "r2");
  assert.equal(remember(), "true");
});

test("stale profile and biometric writes cannot survive a clear or enter a new session", async () => {
  const { owner, disk } = fixture();
  const scope = await owner.replace(0, "a", "r", true);
  const started = deferred<void>(), release = deferred<void>();
  const oldWrite = owner.withSessionStorage(scope, async () => {
    started.resolve(); await release.promise; disk.set("biometric", "old");
  });
  const oldFailure = assert.rejects(oldWrite, changed);
  await started.promise;
  const delayedProfile = owner.writeProfile(scope, "old-profile");
  const profileFailure = assert.rejects(delayedProfile, changed);
  const clear = owner.clear(scope, async () => { disk.delete("biometric"); });
  const next = owner.replace(owner.getGeneration(), "b", "s", true);
  release.resolve();
  await oldFailure; await profileFailure; await clear;
  const newScope = await next;
  assert.equal(disk.has("biometric"), false);
  await assert.rejects(owner.readProfile(scope), changed);
  await assert.rejects(owner.replace(scope, "stale-login", "stale-r", true), changed);
  await owner.writeProfile(newScope, "new-profile");
  assert.equal(await owner.readProfile(newScope), "new-profile");
});

test("temporary refresh/secure storage failure leaves current credentials accessible and recovery remains possible", async () => {
  const { owner, storage, disk } = fixture();
  const scope = await owner.replace(0, "a", "r", true);
  assert.equal((await owner.refreshOnce(scope, async () => ({status: "unavailable"}))).status, "unavailable");
  assert.equal(await owner.getToken(), "a");
  const write = storage.set;
  storage.set = async (key, value) => { if (key === tokenKey) throw Error("Secure storage unavailable"); await write(key, value); };
  assert.equal((await owner.refreshOnce(scope, async () => renewed("a2", "r2"))).status, "unavailable");
  assert.equal(await owner.getRefreshToken(), "r2");
  storage.set = write;
  assert.equal(await owner.rememberCurrent(scope), true);
  assert.equal(disk.get(refreshKey), "r2");
  assert.equal(disk.get(tokenKey), "a2");
});

test("failed local deletion leaves an explicit logout marker that blocks cold-start recovery", async () => {
  const { owner, storage, disk, remember } = fixture();
  const scope = await owner.replace(0, "old", "old-r", true);
  const remove = storage.remove;
  storage.remove = async key => { if (key === tokenKey || key === refreshKey) throw Error("simulated native delete failure"); await remove(key); };
  assert.equal(await owner.clear(scope), "old");
  assert.equal(remember(), "false");
  assert.equal(disk.get(tokenKey), "old");
  assert.equal(disk.get(refreshKey), "old-r");
  const restarted = createSessionCredentials(storage, () => {});
  assert.equal(await restarted.getToken(), null);
  assert.equal(await restarted.getRefreshToken(), null);
  storage.remove = remove;
  const next = await restarted.replace(0, "new", "new-r", true);
  assert.equal(await restarted.getToken(next), "new");
  assert.equal(disk.get(refreshKey), "new-r");
  assert.equal(remember(), "true");
});

test("failed replacement cannot leave a mixed-account pair or a resumable partial identity", async () => {
  const { owner, disk, storage, remember } = fixture();
  const first = await owner.replace(0, "first", "first-r", true);
  const original = storage.set;
  storage.set = async (key, value) => {
    if (key === tokenKey && value === "second") throw Error("simulated access write failure");
    await original(key, value);
  };
  await assert.rejects(owner.replace(first, "second", "second-r", true), /simulated access write failure/);
  const restarted = createSessionCredentials(storage, () => {});
  assert.equal(await restarted.getToken(), null);
  assert.equal(await restarted.getRefreshToken(), null);
  assert.equal(await owner.getToken(), null);
  assert.equal(disk.size, 0);
  assert.equal(remember(), null);
});

test("500 adversarial credential ownership cycles reject stale renewals without stale disk values", async () => {
  for (let i = 0; i < 500; i++) {
    const { owner, disk } = fixture();
    const scope = await owner.replace(0, "old", "old-r", true);
    const started = deferred<void>(), reply = deferred<ReturnType<typeof renewed>>();
    const late = owner.refreshOnce(scope, async () => { started.resolve(); return reply.promise; });
    const rejected = assert.rejects(late, changed);
    await started.promise;
    const clear = owner.clear(scope);
    const next = await owner.replace(owner.getGeneration(), "new", "new-r", i % 2 === 0);
    await clear;
    reply.resolve(renewed("wrong", "wrong-r"));
    await rejected;
    assert.equal(await owner.getToken(next), "new");
    assert.equal(await owner.getRefreshToken(next), "new-r");
    assert.ok(![...disk.values()].some(v => v.startsWith("wrong") || v.startsWith("old")));
    await owner.clear(next);
    assert.equal(disk.size, 0);
  }
  console.log(JSON.stringify({ credentialCycles: 500, staleRefreshesRejected: 500, staleDiskValues: 0 }));
});

test("authenticated request, logout, profile and push owners are wired to scope checks", () => {
  const api = readRepo("athoo-app/services/api.ts");
  const auth = readRepo("athoo-app/context/AuthContext.tsx");
  const push = readRepo("athoo-app/services/NotificationService.ts");
  assert.match(api, /if \(auth\) assertSessionCurrent\(scope\)/);
  assert.match(api, /checkRequest\(\);\s+const raw = response\.text/);
  assert.match(api, /refreshAccessTokenOnce\(scope, requestToken\)/);
  assert.match(api, /if \(latest && latest !== requestToken\) throw sessionChangedError\(\)/);
  assert.match(api, /\(!auth \|\| isSessionCurrent\(scope\)\)/);
  assert.match(auth, /const cleared = clearToken\(scope, disableQuickLogin \? disableBiometric : undefined\)/);
  assert.match(auth, /const \[token, deviceId\] = await Promise\.all\(\[\s+clearLocalSession\(true, scope\)/);
  assert.match(auth, /await logoutPromiseRef\.current;\s+assertSessionCurrent\(scope\)/);
  assert.equal((auth.match(/scope = await installSession\(scope, res\.token/g) || []).length, 4);
  assert.match(auth, /writeSessionProfile\(sessionUser\.scope, JSON\.stringify\(user\)\)/);
  assert.match(auth, /rememberCurrentCredentials\(scope\)/);
  assert.match(push, /this\.tokenSyncGeneration\+\+;\s+this\.tokenSyncController\?\.abort\(\)/);
  assert.match(push, /await this\.tokenSyncPromise;\s+if \(!current\(\)\) return/);
  assert.match(push, /if \(!expoPushToken \|\| !current\(\)\) return/);
  assert.match(push, /if \(!current\(\)\) return;\s+this\.syncedSessionKey = syncSessionKey/);
});
