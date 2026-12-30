import type { SessionRefreshResult } from "./sessionRefreshPolicy";

const TOKEN_KEY = "athoo_token";
const REFRESH_KEY = "athoo_refresh_token";
const PROFILE_KEY = "athoo_session_user_cache";
const TOKEN_KEYS = [TOKEN_KEY, "token", "authToken", "accessToken", "jwt", "sessionToken", "athoo_auth_token"];

type Storage = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
  getRemember: () => Promise<string | null>;
  setRemember: (value: boolean) => Promise<void>;
  removeRemember: () => Promise<void>;
};
type RefreshReply = { status: "renewed"; token: string; refreshToken: string } |
  { status: "missing" | "rejected" | "unavailable" };

export function sessionChangedError() {
  return Object.assign(new Error("Your session changed. Please try again."), { code: "SESSION_CHANGED" });
}

/** One credential owner and ordered storage lane. Reads may migrate old
 * AsyncStorage keys, so they must be ordered with deletes and writes too.
 * Network refreshes never hold the storage lane or block a new login. */
export function createSessionCredentials(storage: Storage, onBoundary: () => void) {
  let generation = 0;
  let access: string | null | undefined;
  let refresh: string | null | undefined;
  let accessRevision = 0;
  let tail: Promise<void> = Promise.resolve();
  let activeRefresh: { scope: number; promise: Promise<SessionRefreshResult> } | null = null;
  const current = (scope: number) => scope === generation;
  const assertCurrent = (scope: number) => { if (!current(scope)) throw sessionChangedError(); };
  function ordered<T>(operation: () => Promise<T>): Promise<T> {
    const task = tail.then(operation);
    tail = task.then(() => undefined, () => undefined);
    return task;
  }
  function advance() {
    generation++;
    accessRevision++;
    activeRefresh = null;
    onBoundary();
    return generation;
  }
  async function readAccess(): Promise<string | null> {
    let failure: unknown;
    for (const key of TOKEN_KEYS) {
      try {
        const value = await storage.get(key);
        if (value) return value;
      } catch (error) { failure = error; }
    }
    if (failure) throw failure;
    return null;
  }
  async function getToken(scope = generation): Promise<string | null> {
    if (!current(scope)) return null;
    if (access !== undefined) return access;
    return ordered(async () => {
      if (!current(scope)) return null;
      if (access !== undefined) return access;
      const value = (await storage.getRemember()) === "false" ? null : await readAccess();
      if (!current(scope)) return null;
      return access = value;
    });
  }
  async function getRefreshToken(scope = generation): Promise<string | null> {
    if (!current(scope)) return null;
    if (refresh !== undefined) return refresh;
    return ordered(async () => {
      if (!current(scope)) return null;
      if (refresh !== undefined) return refresh;
      const value = (await storage.getRemember()) === "false" ? null : await storage.get(REFRESH_KEY);
      if (!current(scope)) return null;
      return refresh = value;
    });
  }
  async function persistPair(token: string, refreshToken: string | null, remember: boolean) {
    // Persist the rotated refresh first. If a same-session access write
    // fails, a restart can still recover using the new refresh credential.
    if (remember && refreshToken) await storage.set(REFRESH_KEY, refreshToken);
    else await storage.remove(REFRESH_KEY);
    if (remember) await storage.set(TOKEN_KEY, token);
    else await storage.remove(TOKEN_KEY);
    await storage.setRemember(remember);
  }
  async function removeLegacy() {
    // Do not allow a canonical token absent in a memory-only session to fall
    // back to a credential left by an earlier app version.
    for (const key of TOKEN_KEYS.slice(1)) await storage.remove(key);
  }
  async function replace(scope: number, token: string, refreshToken: string | null, remember: boolean): Promise<number> {
    assertCurrent(scope);
    const next = advance();
    access = token;
    refresh = refreshToken;
    try {
      await ordered(async () => {
        // An interrupted account replacement must not mix a former access
        // token with the new refresh token. Existing false-remember marker
        // keeps startup fail-closed until the entire replacement persists.
        await storage.setRemember(false);
        await storage.remove(PROFILE_KEY);
        await removeLegacy();
        await storage.remove(TOKEN_KEY);
        await storage.remove(REFRESH_KEY);
        await persistPair(token, refreshToken, remember);
      });
      assertCurrent(next);
      return next;
    } catch (error) {
      if (current(next)) await clear(next);
      throw error;
    }
  }
  function clear(scope = generation, clearLocalSecurity?: () => Promise<void>): Promise<string | null> {
    assertCurrent(scope);
    const previous = access;
    advance();
    access = null;
    refresh = null;
    return ordered(async () => {
      // Capture the old access token for best-effort server revocation, even
      // if logout preceded the first storage read. Never cache it again.
      const token = previous === undefined
        ? await storage.getRemember().then(value => value === "false" ? null : readAccess()).catch(() => null)
        : previous;
      // Set a durable logout marker before deleting anything. If a native
      // delete fails, retain it so a later startup cannot resurrect tokens.
      await storage.setRemember(false).catch(() => undefined);
      let removed = true;
      for (const key of [...TOKEN_KEYS, REFRESH_KEY, PROFILE_KEY]) {
        try { await storage.remove(key); } catch { removed = false; }
      }
      if (removed) await storage.removeRemember().catch(() => undefined);
      await clearLocalSecurity?.().catch(() => undefined);
      return token;
    });
  }
  async function replaceRoleAccess(scope: number, token: string) {
    assertCurrent(scope);
    access = token;
    accessRevision++;
    onBoundary();
    await ordered(async () => {
      const remember = (await storage.getRemember()) === "true";
      if (remember) await storage.set(TOKEN_KEY, token);
      else await storage.remove(TOKEN_KEY);
      await storage.setRemember(remember);
    });
    assertCurrent(scope);
  }
  async function rememberCurrent(scope: number): Promise<boolean> {
    // Hydrate first if needed, then capture the newest pair in the lane.
    await getToken(scope);
    await getRefreshToken(scope);
    return ordered(async () => {
      assertCurrent(scope);
      if (!access || !refresh) return false;
      await persistPair(access, refresh, true);
      assertCurrent(scope);
      return true;
    });
  }
  async function withSessionStorage<T>(scope: number, work: () => Promise<T>): Promise<T> {
    return ordered(async () => {
      assertCurrent(scope);
      const result = await work();
      assertCurrent(scope);
      return result;
    });
  }
  async function clearProfile(scope: number) {
    return withSessionStorage(scope, () => storage.remove(PROFILE_KEY));
  }
  async function readProfile(scope: number) {
    return ordered(async () => {
      assertCurrent(scope);
      const value = await storage.get(PROFILE_KEY);
      assertCurrent(scope);
      return value;
    });
  }
  async function writeProfile(scope: number, value: string) {
    return ordered(async () => {
      assertCurrent(scope);
      await storage.set(PROFILE_KEY, value);
      assertCurrent(scope);
    });
  }
  function refreshOnce(
    scope: number,
    exchange: (refreshToken: string) => Promise<RefreshReply>,
    rejectedAccess?: string | null,
  ): Promise<SessionRefreshResult> {
    if (!current(scope)) return Promise.reject(sessionChangedError());
    // A delayed 401 from a token already rotated by another request must
    // reuse the newer access token, not rotate again or expire that session.
    if (rejectedAccess !== undefined && access && access !== rejectedAccess) {
      return Promise.resolve({ status: "renewed", token: access });
    }
    if (activeRefresh?.scope === scope) return activeRefresh.promise;
    const revision = accessRevision;
    const task = (async (): Promise<SessionRefreshResult> => {
      try {
        const token = await getRefreshToken(scope);
        assertCurrent(scope);
        if (!token) return { status: "missing" };
        const result = await exchange(token);
        assertCurrent(scope);
        if (result.status !== "renewed") return { status: result.status };
        return await ordered(async () => {
          assertCurrent(scope);
          const remember = (await storage.getRemember()) !== "false";
          assertCurrent(scope);
          // A same-session role switch may have issued a newer access
          // credential; keep it while still persisting the rotated refresh.
          const newestAccess = accessRevision === revision || !access ? result.token : access;
          access = newestAccess;
          accessRevision++;
          refresh = result.refreshToken;
          await persistPair(newestAccess, result.refreshToken, remember);
          assertCurrent(scope);
          return { status: "renewed", token: access! };
        });
      } catch {
        assertCurrent(scope);
        return { status: "unavailable" };
      }
    })();
    const flight = { scope, promise: task };
    activeRefresh = flight;
    void task.finally(() => { if (activeRefresh === flight) activeRefresh = null; }).catch(() => undefined);
    return task;
  }
  return { getGeneration: () => generation, current, assertCurrent, getToken, getRefreshToken,
    replace, clear, replaceRoleAccess, rememberCurrent, readProfile, writeProfile, clearProfile, withSessionStorage, refreshOnce };
}
