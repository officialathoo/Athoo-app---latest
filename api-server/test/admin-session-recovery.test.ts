import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { api, getRefreshToken, getToken, saveSessionTokens, setApiBase } from "../../admin-panel/src/lib/api.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function session(t: TestContext) {
  const reload = t.mock.fn();
  for (const [name, value] of Object.entries({
    localStorage: memoryStorage(),
    sessionStorage: memoryStorage(),
    window: { setTimeout, clearTimeout, location: { reload } },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  setApiBase("https://api.example.test");
  saveSessionTokens("access-before-refresh", "refresh-before");
  return reload;
}

test("an admin refresh outage preserves the current session", async (t) => {
  const reload = session(t);
  t.mock.method(globalThis, "fetch", async (url: string) =>
    Response.json({}, { status: url.endsWith("/refresh") ? 503 : 401 }));
  await assert.rejects(api("/api/admin/me"), { code: "ADMIN_SESSION_RECONNECT" });
  assert.equal(getToken(), "access-before-refresh");
  assert.equal(getRefreshToken(), "refresh-before");
  assert.equal(reload.mock.callCount(), 0);
});

test("a late unauthorized response reuses the rotated token", async (t) => {
  const reload = session(t);
  let refreshCalls = 0;
  const late = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
    if (url.endsWith("/refresh")) {
      refreshCalls += 1;
      return Response.json({ token: "access-after-refresh", refreshToken: "refresh-after", user: { role: "admin" } });
    }
    if (new Headers(request.headers).get("authorization") === "Bearer access-after-refresh") return Response.json({ ok: true });
    return url.endsWith("/slow") ? late.promise : Response.json({}, { status: 401 });
  });
  const slow = api("/api/admin/slow");
  assert.deepEqual(await api("/api/admin/me"), { ok: true });
  late.resolve(Response.json({}, { status: 401 }));
  assert.deepEqual(await slow, { ok: true });
  assert.equal(refreshCalls, 1);
  assert.equal(reload.mock.callCount(), 0);
});

test("a rejected refresh clears an expired admin session", async (t) => {
  const reload = session(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 401 }));
  await assert.rejects(api("/api/admin/me"), { status: 401 });
  assert.equal(getToken(), "");
  assert.equal(getRefreshToken(), "");
  assert.equal(reload.mock.callCount(), 1);
});

test("an in-flight refresh cannot replace credentials from a new login", async (t) => {
  const reload = session(t);
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (!url.endsWith("/refresh")) return Response.json({}, { status: 401 });
    started.resolve();
    return pending.promise;
  });
  const formerRequest = api("/api/admin/me");
  await started.promise;
  saveSessionTokens("new-account-access", "new-account-refresh");
  pending.resolve(Response.json({ token: "old-account-access", refreshToken: "old-account-refresh", user: { role: "admin" } }));
  await assert.rejects(formerRequest, { status: 401 });
  assert.equal(getToken(), "new-account-access");
  assert.equal(getRefreshToken(), "new-account-refresh");
  assert.equal(reload.mock.callCount(), 0);
});
