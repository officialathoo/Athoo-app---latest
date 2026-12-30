import { appLogger } from "@/lib/logger";
import { isExpoGoRuntime } from "@/lib/runtimeEnvironment";
import {
  cleanupDeprecatedNotificationChannels,
  deprecatedNotificationChannelIds,
  notificationCategoryForType,
  notificationPolicies,
  type NotificationCategory,
} from "@/config/notifications";
import { soundService } from "@/services/SoundService";
import { Alert, Linking, Platform } from "react-native";
import Constants from "expo-constants";
import { getDeviceId } from "@/services/deviceIdentity";

function normalizeApiBaseUrl(value: string): string {
  return String(value || "").trim().replace(/\/$/, "");
}

let Notifications: typeof import("expo-notifications") | null = null;
let handlerConfigured = false;
const PUSH_TOKEN_FAST_PATH_MS = 5 * 60_000;

async function loadNotifications() {
  if (Notifications) return Notifications;
  try {
    Notifications = await import("expo-notifications");

    if (!handlerConfigured) {
      Notifications.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowAlert: true,
          shouldPlaySound: true,
          shouldSetBadge: true,
          shouldShowBanner: true,
          shouldShowList: true,
        }),
      });
      handlerConfigured = true;
    }
  } catch {
    Notifications = null;
  }
  return Notifications;
}

export type NotificationDiagnostics = {
  supported: boolean;
  expoGo: boolean;
  permissionGranted: boolean;
  channelsCreated: boolean;
  projectIdConfigured: boolean;
  lastTokenSyncAt: number | null;
  policies: typeof notificationPolicies;
};

class NotificationService {
  private channelsCreated = false;
  private permissionGranted = false;
  private initPromise: Promise<void> | null = null;
  private syncedSessionKey: string | null = null;
  private lastSyncedAt = 0;
  private tokenSyncPromise: Promise<void> | null = null;
  private tokenSyncSessionKey: string | null = null;
  private tokenSyncGeneration = 0;
  private tokenSyncController: AbortController | null = null;
  private blockedAlertShown = false;
  private fallbackScheduleByNotificationId = new Map<string, string>();

  async init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._init().catch((error) => {
      // Permit a later foreground retry after a temporary native-module error.
      this.initPromise = null;
      throw error;
    });
    return this.initPromise;
  }

  private async _init(): Promise<void> {
    if (Platform.OS === "web" || isExpoGoRuntime()) return;
    const N = await loadNotifications();
    if (!N) return;

    try {
      await this.ensureAndroidChannels(N);

      const { status: existing, canAskAgain: existingCanAsk } = await N.getPermissionsAsync();
      let final = existing;
      let canAskAgainFinal = existingCanAsk;

      if (existing !== "granted") {
        const result = await N.requestPermissionsAsync();
        final = result.status;
        canAskAgainFinal = result.canAskAgain;
      }

      this.permissionGranted = final === "granted";

      if (!this.permissionGranted && canAskAgainFinal === false && !this.blockedAlertShown) {
        this.blockedAlertShown = true;
        Alert.alert(
          "Notifications Disabled",
          "Enable notifications to receive job alerts, chat messages, incoming calls, and booking updates.",
          [
            { text: "Not Now", style: "cancel" },
            { text: "Open Settings", onPress: () => Linking.openSettings() },
          ],
        );
      }
    } catch (error) {
      this.channelsCreated = false;
      appLogger.debug("notifications", "Notification initialization failed:", error);
      throw error;
    }
  }

  private async refreshPermissionState(N: typeof import("expo-notifications")): Promise<boolean> {
    try {
      const permission = await N.getPermissionsAsync();
      this.permissionGranted = permission.status === "granted";
    } catch {
      this.permissionGranted = false;
    }
    return this.permissionGranted;
  }

  private async ensureAndroidChannels(N: typeof import("expo-notifications")): Promise<void> {
    if (Platform.OS !== "android" || this.channelsCreated) return;

    if (cleanupDeprecatedNotificationChannels) {
      for (const channelId of deprecatedNotificationChannelIds) {
        try {
          await N.deleteNotificationChannelAsync(channelId);
        } catch {
          // A missing or OS-managed channel is harmless.
        }
      }
    }

    const visibility = N.AndroidNotificationVisibility?.PRIVATE;
    const audioUsage = (N as any).AndroidAudioUsage;
    const audioContentType = (N as any).AndroidAudioContentType;
    for (const policy of Object.values(notificationPolicies)) {
      await N.setNotificationChannelAsync(policy.channelId, {
        name: policy.channelName,
        importance:
          policy.importance === "max"
            ? N.AndroidImportance.MAX
            : N.AndroidImportance.HIGH,
        vibrationPattern: policy.vibrationPattern,
        lightColor: policy.lightColor,
        sound: policy.sound,
        enableVibrate: true,
        enableLights: true,
        showBadge: true,
        ...(visibility ? { lockscreenVisibility: visibility } : {}),
        ...(audioUsage && audioContentType
          ? {
              audioAttributes: {
                usage:
                  policy.category === "call"
                    ? audioUsage.NOTIFICATION_RINGTONE
                    : audioUsage.NOTIFICATION,
                contentType: audioContentType.SONIFICATION,
              },
            }
          : {}),
      } as any);
    }
    this.channelsCreated = true;
  }

  resetSyncedToken(): void {
    this.tokenSyncGeneration++;
    this.tokenSyncController?.abort();
    this.tokenSyncController = null;
    this.tokenSyncPromise = null;
    this.tokenSyncSessionKey = null;
    this.syncedSessionKey = null;
    this.lastSyncedAt = 0;
  }

  async getDiagnostics(): Promise<NotificationDiagnostics> {
    await this.init().catch(() => undefined);
    if (Platform.OS !== "web" && !isExpoGoRuntime()) {
      const N = await loadNotifications();
      if (N) await this.refreshPermissionState(N);
    }
    return {
      supported: Platform.OS !== "web" && !isExpoGoRuntime(),
      expoGo: isExpoGoRuntime(),
      permissionGranted: this.permissionGranted,
      channelsCreated: this.channelsCreated,
      projectIdConfigured: Boolean(
        Constants?.expoConfig?.extra?.eas?.projectId || Constants?.easConfig?.projectId,
      ),
      lastTokenSyncAt: this.lastSyncedAt || null,
      policies: notificationPolicies,
    };
  }

  async getExpoPushToken(): Promise<string | null> {
    if (Platform.OS === "web" || isExpoGoRuntime()) return null;
    try {
      await this.init();
    } catch {
      return null;
    }
    const N = await loadNotifications();
    if (!N || !(await this.refreshPermissionState(N))) return null;

    try {
      const projectId =
        Constants?.expoConfig?.extra?.eas?.projectId ||
        Constants?.easConfig?.projectId;

      if (!projectId) {
        appLogger.warn("notifications", "EAS project ID is missing; push token cannot be generated");
        return null;
      }

      const token = await N.getExpoPushTokenAsync({ projectId });
      return token?.data || null;
    } catch (error) {
      appLogger.debug("notifications", "getExpoPushToken failed:", error);
      return null;
    }
  }

  async syncPushToken(
    apiBaseUrl: string,
    authToken: string,
    options: { force?: boolean } = {},
  ): Promise<void> {
    if (!apiBaseUrl || !authToken) return;
    const baseUrl = normalizeApiBaseUrl(apiBaseUrl);
    const syncSessionKey = `${baseUrl}\u0000${authToken}`;
    const generation = this.tokenSyncGeneration;
    const current = () => generation === this.tokenSyncGeneration;
    if (!options.force && this.syncedSessionKey === syncSessionKey &&
        Date.now() - this.lastSyncedAt < PUSH_TOKEN_FAST_PATH_MS) return;
    if (this.tokenSyncPromise) {
      if (this.tokenSyncSessionKey === syncSessionKey) return this.tokenSyncPromise;
      await this.tokenSyncPromise;
      if (!current()) return;
      return this.syncPushToken(apiBaseUrl, authToken, options);
    }

    this.tokenSyncSessionKey = syncSessionKey;
    const syncTask = (async () => {
      const expoPushToken = await this.getExpoPushToken();
      if (!expoPushToken || !current()) return;
      const controller = new AbortController();
      this.tokenSyncController = controller;
      const timeout = setTimeout(() => controller.abort(), 10_000);

      try {
        const deviceId = await getDeviceId();
        if (!current()) return;
        const response = await fetch(`${baseUrl}/api/auth/push-token`, {
          method: "PATCH",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
            "X-Athoo-Device-Id": deviceId,
          },
          body: JSON.stringify({ expoPushToken, platform: Platform.OS }),
        });
        if (!response.ok) throw new Error(`Push token sync failed (${response.status})`);
        if (!current()) return;
        this.syncedSessionKey = syncSessionKey;
        this.lastSyncedAt = Date.now();
      } catch (error) {
        appLogger.debug("notifications", "syncPushToken failed:", error);
      } finally {
        clearTimeout(timeout);
      }
    })().finally(() => {
      if (!current()) return;
      this.tokenSyncPromise = null;
      this.tokenSyncSessionKey = null;
      this.tokenSyncController = null;
    });

    this.tokenSyncPromise = syncTask;
    return syncTask;
  }

  /**
   * Realtime WebSocket events only need an audio fallback in runtimes that do
   * not receive native remote push sounds. Native builds rely on the server
   * push, preventing duplicate foreground sounds and duplicate notifications.
   */
  async playRealtimeFallback(type: unknown): Promise<void> {
    if (Platform.OS !== "web" && !isExpoGoRuntime()) return;
    const category = notificationCategoryForType(type);
    if (category === "call" || category === "job") {
      await soundService.playRingtone().catch(() => soundService.playNotification());
      return;
    }
    if (category === "message") {
      await soundService.playMessage().catch(() => soundService.playNotification());
      return;
    }
    await soundService.playNotification();
  }


  async scheduleRealtimeFallback(
    type: unknown,
    title: string,
    body: string,
    data?: Record<string, unknown>,
  ): Promise<void> {
    const notificationId = String(data?.notificationId || "").trim();
    if (notificationId && this.fallbackScheduleByNotificationId.has(notificationId)) return;

    const category = notificationCategoryForType(type);
    const identifier = await this.schedule(category, String(type || "system"), title, body, {
      ...(data || {}),
      localFallback: true,
    });
    if (!notificationId || !identifier) return;

    this.fallbackScheduleByNotificationId.set(notificationId, identifier);
    while (this.fallbackScheduleByNotificationId.size > 200) {
      const oldest = this.fallbackScheduleByNotificationId.keys().next().value as string | undefined;
      if (!oldest) break;
      this.fallbackScheduleByNotificationId.delete(oldest);
    }
  }

  async acknowledgeNativeDelivery(notificationId: unknown): Promise<void> {
    const normalizedId = String(notificationId || "").trim();
    if (!normalizedId) return;
    const scheduledIdentifier = this.fallbackScheduleByNotificationId.get(normalizedId);
    if (!scheduledIdentifier) return;
    this.fallbackScheduleByNotificationId.delete(normalizedId);

    if (Platform.OS === "web" || isExpoGoRuntime()) return;
    const N = await loadNotifications();
    if (!N) return;
    await N.cancelScheduledNotificationAsync(scheduledIdentifier).catch(() => undefined);
  }

  async scheduleBookingAlert(title: string, body: string, data?: Record<string, unknown>): Promise<void> {
    await this.schedule("job", "booking", title, body, data);
  }

  async scheduleMessageAlert(title: string, body: string, data?: Record<string, unknown>): Promise<void> {
    await this.schedule("message", "message", title, body, data);
  }

  async scheduleStatusAlert(title: string, body: string, data?: Record<string, unknown>): Promise<void> {
    await this.schedule("general", "status", title, body, data);
  }

  async scheduleBroadcastAlert(title: string, body: string, data?: Record<string, unknown>): Promise<void> {
    await this.schedule("job", "broadcast", title, body, data);
  }

  async scheduleResponseAlert(title: string, body: string, data?: Record<string, unknown>): Promise<void> {
    await this.schedule("job", "provider_response", title, body, data);
  }

  async scheduleCallAlert(title: string, body: string, data?: Record<string, unknown>): Promise<void> {
    await this.schedule("call", "call", title, body, data);
  }

  private async schedule(
    category: NotificationCategory,
    type: string,
    title: string,
    body: string,
    data?: Record<string, unknown>,
  ): Promise<string | null> {
    if (Platform.OS === "web" || isExpoGoRuntime()) {
      await this.playRealtimeFallback(type).catch(() => undefined);
      return null;
    }
    await this.init();
    const N = await loadNotifications();
    if (!N || !this.permissionGranted) return null;

    const policy = notificationPolicies[category];
    try {
      const identifier = await N.scheduleNotificationAsync({
        content: {
          title,
          body,
          sound: policy.sound,
          priority: N.AndroidNotificationPriority.HIGH,
          vibrate: policy.vibrationPattern,
          data: {
            type,
            notificationCategory: category,
            channelId: policy.channelId,
            ...(data || {}),
          },
        },
        trigger:
          Platform.OS === "android"
            ? ({ seconds: 1, channelId: policy.channelId, repeats: false } as any)
            : null,
      });
      return identifier;
    } catch (error) {
      appLogger.debug("notifications", "schedule notification failed:", error);
      return null;
    }
  }

  async clearBadge(): Promise<void> {
    if (Platform.OS === "web" || isExpoGoRuntime()) return;
    const N = await loadNotifications();
    if (!N) return;
    try {
      await N.setBadgeCountAsync(0);
    } catch {}
  }
}

export { notificationCategoryForType } from "@/config/notifications";
export type { NotificationCategory } from "@/config/notifications";
export const notificationService = new NotificationService();
