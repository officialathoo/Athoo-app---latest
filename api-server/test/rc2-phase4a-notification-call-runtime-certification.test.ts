import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

function read(path: string): string {
  return fs.readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
}

test("Expo Go detection does not disable notifications in development clients", () => {
  const runtime = read("athoo-app/lib/runtimeEnvironment.ts");
  assert.match(runtime, /storeclient/);
  assert.doesNotMatch(runtime, /__DEV__/);
  assert.doesNotMatch(runtime, /owner !== "standalone"/);
});

test("notification policies are portable and shared through build-time runtime config", () => {
  const config = read("athoo-app/app.config.js");
  const mobile = read("athoo-app/config/notifications.ts");
  const server = read("api-server/src/lib/push.ts");
  assert.match(config, /NOTIFICATION_CONFIG/);
  assert.match(config, /NOTIFICATION_JOB_CHANNEL_ID/);
  assert.match(config, /NOTIFICATION_CALL_SOUND_ASSET/);
  assert.match(mobile, /notificationPolicies/);
  assert.match(server, /NOTIFICATION_JOB_CHANNEL_ID/);
  assert.match(server, /PUSH_PROVIDER_ENDPOINT/);
  assert.match(server, /getPushConfigurationStatus/);
});

test("native realtime delivery no longer schedules duplicate local notifications or sounds", () => {
  const notificationContext = read("athoo-app/context/NotificationContext.tsx");
  const broadcast = read("athoo-app/context/BroadcastContext.tsx");
  const booking = read("athoo-app/context/BookingContext.tsx");
  const negotiation = read("athoo-app/context/NegotiationContext.tsx");
  const providerTabs = read("athoo-app/app/(provider)/(tabs)/_layout.tsx");
  assert.match(notificationContext, /playRealtimeFallback/);
  assert.doesNotMatch(broadcast, /scheduleBroadcastAlert|scheduleResponseAlert|soundService/);
  assert.doesNotMatch(providerTabs, /scheduleBroadcastAlert|soundService/);
  assert.doesNotMatch(booking, /scheduleBookingAlert|scheduleStatusAlert|soundService/);
  assert.doesNotMatch(negotiation, /scheduleStatusAlert|soundService/);
});

test("app ringtone stops in background so native call channel owns background audio", () => {
  const calls = read("athoo-app/context/CallContext.tsx");
  const sound = read("athoo-app/services/SoundService.ts");
  assert.match(calls, /appStateRef\.current === "active"/);
  assert.match(calls, /Background\/killed-app recovery is owned by the native call notification/);
  assert.match(sound, /applyAlertAudioMode/);
  assert.match(sound, /stopAllOneShotSounds/);
  assert.match(sound, /playThroughEarpieceAndroid: false/);
});

test("health endpoints expose safe push diagnostics", () => {
  const app = read("api-server/src/app.ts");
  const health = read("api-server/src/routes/health.ts");
  assert.match(app, /getRuntimePushConfigurationStatus/);
  assert.match(health, /getRuntimePushConfigurationStatus/);
});

test("Android builds embed the Firebase file for the selected app only", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "athoo-firebase-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = fileURLToPath(new URL("../../athoo-app/app.config.js", import.meta.url));
  const fixture = join(dir, "google-services.json");
  const run = (file: string) => spawnSync(process.execPath, [
    "-e", "console.log(JSON.stringify(require(process.argv[1]).expo.android.googleServicesFile ?? null));", configPath,
  ], {
    encoding: "utf8",
    env: { ...process.env, GOOGLE_SERVICES_JSON: file, ANDROID_PACKAGE: "com.athoo.fixture" },
  });

  const absent = run("");
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(absent.stdout.trim(), "null");

  writeFileSync(fixture, JSON.stringify({
    project_info: { project_number: "12345" },
    client: [{ client_info: {
      android_client_info: { package_name: "com.athoo.fixture" }, mobilesdk_app_id: "1:12345:android:fixture",
    } }],
  }));
  const matched = run(fixture);
  assert.equal(matched.status, 0, matched.stderr);
  assert.equal(JSON.parse(matched.stdout), fixture);

  writeFileSync(fixture, JSON.stringify({
    project_info: { project_number: "12345" },
    client: [{ client_info: {
      android_client_info: { package_name: "com.other.fixture" }, mobilesdk_app_id: "1:12345:android:fixture",
    } }],
  }));
  const different = run(fixture);
  assert.notEqual(different.status, 0);
  assert.match(different.stderr, /does not match the selected Android package/);
});
