import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

test("actual mobile HTTP client rejects superseded responses and deduplicates token rotations", async t => {
  // Bundle the real API client and lifecycle logic; mock only platform-native
  // dependencies and fetch transport, with a non-routable test API origin.
  const root = resolve(import.meta.dirname, "../../athoo-app");
  const temp = await mkdtemp(join(tmpdir(), "athoo-mobile-session-"));
  const originalFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = originalFetch; await rm(temp, { recursive: true, force: true }); });
  const modules: Record<string, string> = {
    "react-native": 'export const Platform = { OS:"android" };',
    "expo-constants": 'export default {expoConfig:{extra:{}}};',
    "@react-native-async-storage/async-storage": 'const m=new Map();export default {getItem:async k=>m.get(k)??null,setItem:async(k,v)=>{m.set(k,v)},removeItem:async k=>{m.delete(k)}};',
    "@/services/secureSessionStorage": 'const m=new Map();export const getSecureItem=async k=>m.get(k)??null;export const setSecureItem=async(k,v)=>{m.set(k,v)};export const removeSessionCredential=async k=>{m.delete(k)};',
    "@/services/storage": 'export const uploadPickedImage=async()=>{throw Error("Unexpected upload in session fixture")};',
    "@/services/deviceIdentity": 'export const getDeviceId=async()=>"isolated-device-fixture";',
  };
  const result = await build({
    absWorkingDir: root,
    entryPoints: [join(root, "services/api.ts")],
    tsconfig: join(root, "tsconfig.json"),
    platform: "node", format: "cjs", bundle: true, write: false,
    define: { "process.env.EXPO_PUBLIC_API_BASE_URL": JSON.stringify("https://session-fixture.invalid") },
    plugins: [{ name: "isolated-native-mocks", setup(b) {
      b.onResolve({ filter: /.*/ }, args => Object.hasOwn(modules, args.path) ? { path: args.path, namespace: "fixture" } : null);
      b.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: modules[args.path], loader: "js" }));
    } }],
  });
  const file = join(temp, "client.cjs");
  await writeFile(file, result.outputFiles[0].contents);
  const m = createRequire(import.meta.url)(file) as typeof import("../../athoo-app/services/api");
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  let calls = 0, unauthorized = 0;
  m.setUnauthorizedHandler(() => { unauthorized++; void m.clearToken(); });
  const install = async (a: string, r: string) => m.replaceSessionCredentials(m.getSessionGeneration(), a, r, true);
  const pathOf = (input: RequestInfo | URL) => { const url = new URL(String(input)); assert.equal(url.origin, "https://session-fixture.invalid"); return url.pathname; };
  const bearer = (init?: RequestInit) => new Headers(init?.headers).get("Authorization");
  await install("old-a", "old-r");

  const started = deferred<void>(), late401 = deferred<Response>();
  globalThis.fetch = async (input, init) => {
    calls++;
    assert.equal(pathOf(input), "/api/auth/me");
    assert.equal(bearer(init), "Bearer old-a");
    started.resolve();
    return late401.promise;
  };
  const oldRequest = m.api.getMe();
  const oldRejected = assert.rejects(oldRequest, { code: "SESSION_CHANGED" });
  await started.promise;
  await m.clearToken();
  await install("new-a", "new-r");
  late401.resolve(json(401, { error: "old session invalid" }));
  await oldRejected;
  assert.equal(calls, 1);
  assert.equal(unauthorized, 0);
  assert.equal(await m.getToken(), "new-a");

  const successStarted = deferred<void>(), lateSuccess = deferred<Response>();
  globalThis.fetch = async (input, init) => {
    assert.equal(pathOf(input), "/api/auth/me");
    assert.equal(bearer(init), "Bearer new-a");
    successStarted.resolve(); return lateSuccess.promise;
  };
  const oldSuccess = m.api.getMe(), rejectSuccess = assert.rejects(oldSuccess, { code: "SESSION_CHANGED" });
  await successStarted.promise;
  await m.clearToken();
  await install("current-a", "current-r");
  lateSuccess.resolve(json(200, { user: { id: "old-account" } }));
  await rejectSuccess;

  // Two real HTTP requests with staggered 401 replies: only the first
  // performs rotation. The later one sees the newer access token.
  const bothStarted = deferred<void>(), blocked = [deferred<Response>(), deferred<Response>()];
  let oldGets = 0, refreshCalls = 0, renewedGets = 0;
  globalThis.fetch = async (input, init) => {
    const path = pathOf(input);
    if (path === "/api/auth/refresh") {
      refreshCalls++;
      assert.equal(JSON.parse(String(init?.body)).refreshToken, "current-r");
      return json(200, { token: "renewed-a", refreshToken: "renewed-r" });
    }
    assert.equal(path, "/api/auth/me");
    if (bearer(init) === "Bearer current-a") {
      const entry = blocked[oldGets++];
      if (oldGets === 2) bothStarted.resolve();
      return entry.promise;
    }
    assert.equal(bearer(init), "Bearer renewed-a");
    renewedGets++;
    return json(200, { user: { id: "current-account" } });
  };
  const one = m.api.getMe(), two = m.api.getMe();
  await bothStarted.promise;
  blocked[0].resolve(json(401, { error: "expired" }));
  assert.equal((await one).user.id, "current-account");
  blocked[1].resolve(json(401, { error: "expired" }));
  assert.equal((await two).user.id, "current-account");
  assert.equal(refreshCalls, 1);
  assert.equal(renewedGets, 2);
  assert.equal(await m.getRefreshToken(), "renewed-r");

  // An older refresh completing during a new generation must not write
  // credentials or invoke the current generation's unauthorized callback.
  const refreshStarted = deferred<void>(), lateRefresh = deferred<Response>();
  globalThis.fetch = async (input, init) => {
    const path = pathOf(input);
    if (path === "/api/auth/refresh") {
      const value = JSON.parse(String(init?.body)).refreshToken;
      if (value === "renewed-r") { refreshStarted.resolve(); return lateRefresh.promise; }
      assert.equal(value, "latest-r");
      return json(200, { token: "latest-a2", refreshToken: "latest-r2" });
    }
    if (bearer(init) === "Bearer latest-a2") return json(200, { user: {id: "latest"} });
    return json(401, { error: "expired" });
  };
  const previous = m.api.getMe(), rejectedPrevious = assert.rejects(previous, { code: "SESSION_CHANGED" });
  await refreshStarted.promise;
  await m.clearToken();
  await install("latest-a", "latest-r");
  assert.equal((await m.api.getMe()).user.id, "latest");
  lateRefresh.resolve(json(200, { token: "stale-rotated", refreshToken: "stale-r" }));
  await rejectedPrevious;
  assert.equal(await m.getToken(), "latest-a2");
  assert.equal(await m.getRefreshToken(), "latest-r2");
  assert.equal(unauthorized, 0);

  // Public 401s do not clear a valid session. Authoritative rejection of
  // the latest access and refresh pair still expires it exactly once.
  globalThis.fetch = async input => {
    pathOf(input);
    return json(401, { error: "invalid credentials" });
  };
  await assert.rejects(m.api.loginWithPassword({identifier:"fixture",password:"fixture",role:"customer"}), {status:401});
  assert.equal(unauthorized, 0);
  await assert.rejects(m.api.getMe(), {status:401});
  assert.equal(unauthorized, 1);
  assert.equal(await m.getToken(), null);
  console.log(JSON.stringify({ realClientScenarios: 6, lateCrossSessionResponsesDiscarded: 3, staggeredRefreshRequests: 2, actualRotations: 1, unauthorizedCurrentSessionClears: 1 }));
});
