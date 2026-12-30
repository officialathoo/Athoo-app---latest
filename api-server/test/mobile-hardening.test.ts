import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const api = readFileSync(new URL("../../athoo-app/services/api.ts", import.meta.url), "utf8");
const secureStorage = readFileSync(new URL("../../athoo-app/services/secureSessionStorage.ts", import.meta.url), "utf8");
const authContext = readFileSync(new URL("../../athoo-app/context/AuthContext.tsx", import.meta.url), "utf8");
const layout = readFileSync(new URL("../../athoo-app/app/_layout.tsx", import.meta.url), "utf8");
const notificationService = readFileSync(new URL("../../athoo-app/services/NotificationService.ts", import.meta.url), "utf8");
const notificationContext = readFileSync(new URL("../../athoo-app/context/NotificationContext.tsx", import.meta.url), "utf8");
const authRoutes = readFileSync(new URL("../src/routes/auth.ts", import.meta.url), "utf8");
const push = readFileSync(new URL("../src/lib/push.ts", import.meta.url), "utf8");
const notifications = readFileSync(new URL("../src/lib/notifications.ts", import.meta.url), "utf8");

test("native session tokens use secure storage with legacy migration", () => {
  assert.match(api, /get: getSecureItem, set: setSecureItem, remove: removeSessionCredential/);
  const credentials = readFileSync(new URL("../../athoo-app/services/sessionCredentials.ts", import.meta.url), "utf8");
  assert.match(credentials, /storage\.get\(key\)/);
  assert.match(credentials, /storage\.set\(TOKEN_KEY, token\)/);
  assert.match(secureStorage, /expo-secure-store/);
  assert.match(secureStorage, /One-time migration from older AsyncStorage releases/);
});

test("mobile fails visibly when the API URL is missing", () => {
  assert.match(api, /ATHOO_API_NOT_CONFIGURED/);
  assert.match(api, /isConfigured: Boolean\(API_BASE_URL\)/);
  assert.match(layout, /ApiConfigurationScreen/);
});

test("logout clears local state immediately and performs bounded remote cleanup", () => {
  const clearUserIndex = authContext.indexOf("setScopedUser(clearedScope, null)");
  const remoteCleanupIndex = authContext.indexOf("/api/auth/logout");
  assert.ok(clearUserIndex >= 0 && remoteCleanupIndex >= 0);
  assert.ok(clearUserIndex < remoteCleanupIndex);
  assert.match(authContext, /queryClient\.clear\(\)/);
  assert.match(authContext, /notificationService\.resetSyncedToken\(\)/);
  assert.match(authContext, /\/api\/auth\/logout/);
  assert.match(authContext, /fetchTextWithinDeadline\([\s\S]*?\}, 4000\)\.catch/);
  assert.doesNotMatch(authContext, /router\.replace/);
  assert.match(layout, /function SessionRouteGuard/);
});

test("notification navigation has one owner and supports cold starts", () => {
  assert.doesNotMatch(notificationService, /addNotificationResponseReceivedListener/);
  assert.doesNotMatch(layout, /addNotificationResponseReceivedListener/);
  assert.match(notificationContext, /getLastNotificationResponseAsync/);
  assert.match(notificationContext, /addNotificationResponseReceivedListener\(openResponse\)/);
});

test("cold-start notification taps are captured during the native read and consumed only by a live effect", () => {
  const subscribe = notificationContext.indexOf("addNotificationResponseReceivedListener(openResponse)");
  const read = notificationContext.indexOf("await Notifications.getLastNotificationResponseAsync()");
  assert.ok(subscribe >= 0 && read > subscribe);
  assert.match(notificationContext.slice(read), /getLastNotificationResponseAsync\(\);\s+if \(!mounted\) return;\s+coldStartCheckedRef\.current = true;/);
  assert.match(notificationContext, /const openResponse = \(response: any\) => \{\s+if \(!mounted \|\| !user \|\| !currentRole\) return;/);
});

test("push tokens are validated and stale devices are removed", () => {
  assert.match(authRoutes, /INVALID_PUSH_TOKEN/);
  assert.match(push, /DeviceNotRegistered/);
  assert.match(push, /invalidTokens/);
  assert.match(notifications, /set\(\{[\s\S]*expoPushToken:\s*null[\s\S]*\}\)/);
});

test("notification cache and pending remote responses are isolated per authenticated session", () => {
  assert.match(notificationContext, /const STORAGE_KEY = "athoo_notifications_v3"/);
  assert.match(notificationContext, /!authLoading && userId && currentRole \? `\${STORAGE_KEY}_\${userId}_\${currentRole}` : null/);
  assert.match(notificationContext, /currentSessionRef\.current === session/);
  assert.match(notificationContext, /if \(!mounted \|\| !isCurrentSession\(\)\) return;\s+setNotifications/);
  assert.match(notificationContext, /if \(hydratedSession !== session \|\| !isCurrentSession\(\) \|\| !session\.storageKey\) return;\s+AsyncStorage\.setItem\(session\.storageKey/);
  assert.match(notificationContext, /await api\.getNotifications\(\);\s+if \(!isCurrentSession\(\)\) return;/);
  assert.match(notificationContext, /if \(!currentRole \|\| hydratedSession !== session\) return \[\]/);
  assert.match(notificationContext, /hydratedSession === session && active &&/);
});
