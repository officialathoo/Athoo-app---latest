import AsyncStorage from "@react-native-async-storage/async-storage";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Animated, AppState, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { router } from "expo-router";
import { Feather } from "@expo/vector-icons";
import { redesign } from "@/design/redesign";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import type { AthooTheme } from "@/design/theme";
import { useAuth } from "@/context/AuthContext";
import { api, realtime } from "@/services/api";
import { resolveNotificationTarget } from "@/services/notificationRouting";
import { isExpoGoRuntime } from "@/lib/runtimeEnvironment";
import { notificationService } from "@/services/NotificationService";
import { useNavigationGuard } from "@/hooks/useNavigationGuard";



type NotifType =
  | "booking"
  | "broadcast"
  | "negotiation"
  | "message"
  | "premium"
  | "call"
  | "refund"
  | "withdrawal"
  | "support"
  | "invoice"
  | "system"
  | "success"
  | "warning";

export type AppNotif = {
  id: string;
  type: NotifType;
  title: string;
  message: string;
  timestamp: string;
  read: boolean;
  role?: "customer" | "provider";
  bookingId?: string;
  chatId?: string;
  negotiationId?: string;
  broadcastRequestId?: string;
  callId?: string;
  refundId?: string;
  subscriptionId?: string;
  withdrawalId?: string;
  ticketId?: string;
  invoiceId?: string;
  link?: string;
  actionLabel?: string;
  onAction?: () => void;
};

type NotifContextType = {
  notifications: AppNotif[];
  unreadCount: number;
  unreadMessageCount: number;
  push: (n: Omit<AppNotif, "id" | "timestamp" | "read">) => void;
  addNotification: (n: {
    title: string;
    body?: string;
    message?: string;
    type: NotifType;
    data?: {
      role?: "customer" | "provider";
      bookingId?: string;
      chatId?: string;
      negotiationId?: string;
      broadcastRequestId?: string;
      callId?: string;
      refundId?: string;
      subscriptionId?: string;
      withdrawalId?: string;
      ticketId?: string;
      invoiceId?: string;
      link?: string;
    };
  }) => void;
  markRead: (id: string) => void;
  markAllRead: () => void;
  dismiss: (id: string) => void;
  clearAll: () => void;
  handleNotificationPress: (notif: AppNotif) => void;
};

const NotifContext = createContext<NotifContextType | null>(null);

// Older caches could contain another account's notifications.
const STORAGE_KEY = "athoo_notifications_v3";

const ICON_MAP: Record<NotifType, string> = {
  booking: "calendar",
  negotiation: "dollar-sign",
  message: "message-circle",
  system: "info",
  success: "check-circle",
  warning: "alert-triangle",
  broadcast: "radio",
  premium: "star",
  call: "phone-call",
  refund: "rotate-ccw",
  withdrawal: "credit-card",
  support: "help-circle",
  invoice: "file-text",
};

function notificationAccent(type: NotifType, theme: AthooTheme): string {
  if (type === "warning") return theme.dark ? theme.colors.text : theme.colors.warning;
  if (type === "success") return theme.colors.success;
  return theme.colors.primary;
}

function toStringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

function normalizeNotificationType(rawType: unknown, data?: Record<string, unknown>): NotifType {
  const normalized = String(rawType || "").trim().toLowerCase();
  if (normalized === "chat") return "message";
  if (normalized === "status" || normalized === "info") return "system";
  if (
    normalized === "booking" ||
    normalized === "broadcast" ||
    normalized === "negotiation" ||
    normalized === "message" ||
    normalized === "premium" ||
    normalized === "call" ||
    normalized === "refund" ||
    normalized === "withdrawal" ||
    normalized === "support" ||
    normalized === "invoice" ||
    normalized === "system" ||
    normalized === "success" ||
    normalized === "warning"
  ) {
    return normalized as NotifType;
  }
  if (toStringValue(data?.callId)) return "call";
  if (toStringValue(data?.chatId)) return "message";
  if (toStringValue(data?.negotiationId)) return "negotiation";
  if (toStringValue(data?.broadcastRequestId)) return "broadcast";
  if (toStringValue(data?.bookingId)) return "booking";
  if (toStringValue(data?.refundId)) return "refund";
  if (toStringValue(data?.subscriptionId)) return "premium";
  if (toStringValue(data?.withdrawalId)) return "withdrawal";
  if (toStringValue(data?.ticketId)) return "support";
  if (toStringValue(data?.invoiceId)) return "invoice";
  return "system";
}

function notificationFromResponseData(
  data: Record<string, unknown> | undefined,
  currentRole: "customer" | "provider",
): AppNotif | null {
  if (!data) return null;

  return {
    id: toStringValue(data.notificationId) || `local-response-${Date.now()}`,
    type: normalizeNotificationType(data.type, data),
    title: toStringValue(data.title) || "Notification",
    message: toStringValue(data.body) || toStringValue(data.message) || "",
    timestamp: new Date().toISOString(),
    read: false,
    role:
      toStringValue(data.role) === "provider"
        ? "provider"
        : toStringValue(data.role) === "customer"
        ? "customer"
        : currentRole,
    bookingId: toStringValue(data.bookingId),
    chatId: toStringValue(data.chatId),
    negotiationId: toStringValue(data.negotiationId),
    broadcastRequestId: toStringValue(data.broadcastRequestId),
    callId: toStringValue(data.callId),
    refundId: toStringValue(data.refundId),
    subscriptionId: toStringValue(data.subscriptionId),
    withdrawalId: toStringValue(data.withdrawalId),
    ticketId: toStringValue(data.ticketId),
    invoiceId: toStringValue(data.invoiceId),
    link: toStringValue(data.link),
  };
}

function notificationFromRemoteRecord(
  record: any,
  currentRole: "customer" | "provider",
): AppNotif {
  const data = (record?.data && typeof record.data === "object" ? record.data : {}) as Record<string, unknown>;
  return {
    id: String(record.id),
    type: normalizeNotificationType(record.type, data),
    title: record.title || "Notification",
    message: record.body || record.message || "",
    timestamp: record.createdAt || record.created_at || new Date().toISOString(),
    read: !!(record.isRead ?? record.is_read),
    role: currentRole,
    bookingId: toStringValue(data.bookingId) || toStringValue(record.bookingId),
    chatId: toStringValue(data.chatId) || toStringValue(record.chatId),
    negotiationId: toStringValue(data.negotiationId) || toStringValue(record.negotiationId),
    broadcastRequestId: toStringValue(data.broadcastRequestId) || toStringValue(record.broadcastRequestId),
    callId: toStringValue(data.callId),
    refundId: toStringValue(data.refundId),
    subscriptionId: toStringValue(data.subscriptionId),
    withdrawalId: toStringValue(data.withdrawalId),
    ticketId: toStringValue(data.ticketId),
    invoiceId: toStringValue(data.invoiceId),
    link: toStringValue(record.link) || toStringValue(data.link),
  };
}

function ToastBanner({
  notif,
  onDismiss,
  onPress,
}: {
  notif: AppNotif;
  onDismiss: () => void;
  onPress: () => void;
}) {
  const translateY = useRef(new Animated.Value(-100)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  const { theme } = useTheme();
  const { translate: tr, textAlign, writingDirection } = useLang();
  const styles = useMemo(() => createNotificationStyles(theme), [theme]);
  const icon = ICON_MAP[notif.type] || ICON_MAP.system;
  const color = notificationAccent(notif.type, theme);
  const topPad = Platform.OS === "web" ? 67 : 20;

  useEffect(() => {
    Animated.parallel([
      Animated.spring(translateY, {
        toValue: topPad + 12,
        useNativeDriver: true,
        tension: 80,
        friction: 10,
      }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: 200,
        useNativeDriver: true,
      }),
    ]).start();

    const timer = setTimeout(() => {
      Animated.parallel([
        Animated.timing(translateY, {
          toValue: -120,
          duration: 300,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 0,
          duration: 300,
          useNativeDriver: true,
        }),
      ]).start(() => onDismiss());
    }, 4000);

    return () => clearTimeout(timer);
  }, [opacity, topPad, translateY, onDismiss]);

  return (
    <Animated.View style={[styles.toast, { transform: [{ translateY }], opacity }]}>
      <View style={styles.toastRow}>
        <Pressable style={styles.toastInner} onPress={onPress} accessibilityRole="button">
          <View style={styles.toastIcon}>
            <Feather name={icon as any} size={18} color={color} />
          </View>
          <View style={styles.toastBody}>
            <Text style={[styles.toastTitle, { textAlign, writingDirection }]} numberOfLines={2}>{notif.title}</Text>
            <Text style={[styles.toastMsg, { textAlign, writingDirection }]} numberOfLines={2}>{notif.message}</Text>
          </View>
        </Pressable>
        <Pressable onPress={onDismiss} style={styles.toastClose} accessibilityRole="button" accessibilityLabel={tr("Dismiss notification")}>
          <Feather name="x" size={17} color={theme.colors.textSecondary} />
        </Pressable>
      </View>
      {notif.actionLabel ? (
        <Pressable
          style={styles.toastAction}
          accessibilityRole="button"
          onPress={() => {
            notif.onAction?.();
            onDismiss();
          }}
        >
          <Text style={styles.toastActionText}>{notif.actionLabel}</Text>
        </Pressable>
      ) : null}
    </Animated.View>
  );
}

export function NotificationProvider({ children }: { children: React.ReactNode }) {
  const { user, isLoading: authLoading } = useAuth();
  const { theme } = useTheme();
  const styles = useMemo(() => createNotificationStyles(theme), [theme]);
  const [notifications, setNotifications] = useState<AppNotif[]>([]);
  const [queue, setQueue] = useState<AppNotif[]>([]);
  const [active, setActive] = useState<AppNotif | null>(null);
  const userId = user?.id;
  const currentRole = user?.role === "provider" ? "provider" : user?.role === "customer" ? "customer" : null;
  const session = useMemo(() => ({
    storageKey: !authLoading && userId && currentRole ? `${STORAGE_KEY}_${userId}_${currentRole}` : null,
    remoteFetchInFlight: false,
    lastRemoteSyncAt: 0,
  }), [authLoading, userId, currentRole]);
  const currentSessionRef = useRef<typeof session | null>(null);
  const [hydratedSession, setHydratedSession] = useState<typeof session | null>(null);
  const handledResponseIdsRef = useRef<Set<string>>(new Set());
  const notificationNavigationArmedAtRef = useRef<number>(Number.POSITIVE_INFINITY);
  const coldStartCheckedRef = useRef(false);
  const knownNotificationIdsRef = useRef<Set<string>>(new Set());
  useLayoutEffect(() => {
    currentSessionRef.current = session;
    knownNotificationIdsRef.current.clear();
    handledResponseIdsRef.current.clear();
    setNotifications([]);
    setQueue([]);
    setActive(null);
    setHydratedSession(null);
    return () => {
      currentSessionRef.current = null;
    };
  }, [session]);

  const isCurrentSession = useCallback(
    () => session.storageKey !== null && currentSessionRef.current === session,
    [session],
  );

  useEffect(() => {
    if (hydratedSession !== session) return;
    knownNotificationIdsRef.current = new Set(notifications.map((notification) => notification.id));
  }, [hydratedSession, notifications, session]);

  const ingestNotification = useCallback((notification: AppNotif, showToast = true) => {
    if (!isCurrentSession()) return;
    const alreadyKnown = knownNotificationIdsRef.current.has(notification.id);
    knownNotificationIdsRef.current.add(notification.id);
    setNotifications((previous) => {
      const withoutCurrent = previous.filter((item) => item.id !== notification.id);
      return [notification, ...withoutCurrent].slice(0, 100);
    });
    if (showToast && !alreadyKnown) {
      setQueue((previous) => previous.some((item) => item.id === notification.id) ? previous : [...previous, notification]);
    }
  }, [isCurrentSession]);

  useEffect(() => {
    const { storageKey } = session;
    if (!storageKey) return;
    let mounted = true;

    (async () => {
      let cached: AppNotif[] = [];
      try {
        const raw = await AsyncStorage.getItem(storageKey);
        const parsed: unknown = raw ? JSON.parse(raw) : null;
        if (Array.isArray(parsed)) cached = parsed;
      } catch {
        // The remote inbox can refill an unreadable cache.
      }
      if (!mounted || !isCurrentSession()) return;
      setNotifications((previous) => {
        const existingIds = new Set(previous.map((notification) => notification.id));
        return [...previous, ...cached.filter((notification) => !existingIds.has(notification.id))].slice(0, 100);
      });
      setHydratedSession(session);
    })();

    return () => {
      mounted = false;
    };
  }, [session, isCurrentSession]);

  useEffect(() => {
    if (hydratedSession !== session || !isCurrentSession() || !session.storageKey) return;
    AsyncStorage.setItem(session.storageKey, JSON.stringify(notifications)).catch(() => {});
  }, [hydratedSession, isCurrentSession, notifications, session]);

  const syncRemoteNotifications = useCallback(async (force = false) => {
    if (!isCurrentSession() || hydratedSession !== session || !currentRole || session.remoteFetchInFlight) return;
    const now = Date.now();
    if (!force && now - session.lastRemoteSyncAt < 60_000) return;
    session.remoteFetchInFlight = true;
    try {
      const response = await api.getNotifications();
      if (!isCurrentSession()) return;
      const remote = (response.notifications || []).map((record: any) =>
        notificationFromRemoteRecord(record, currentRole),
      );
      setNotifications((previous) => {
        const preserved = previous.filter((notification) => String(notification.id).startsWith("local-"));
        const merged = new Map<string, AppNotif>();
        [...remote, ...preserved].forEach((notification) => merged.set(notification.id, notification));
        return Array.from(merged.values())
          .sort((left, right) => new Date(right.timestamp).getTime() - new Date(left.timestamp).getTime())
          .slice(0, 100);
      });
      session.lastRemoteSyncAt = Date.now();
    } catch {
    } finally {
      session.remoteFetchInFlight = false;
    }
  }, [currentRole, hydratedSession, isCurrentSession, session]);

  useEffect(() => {
    void syncRemoteNotifications(true);
  }, [syncRemoteNotifications]);

  useEffect(() => {
    if (!user) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void syncRemoteNotifications(false);
    });
    return () => subscription.remove();
  }, [syncRemoteNotifications, user]);


  const visibleNotifications = useMemo(() => {
    if (!currentRole || hydratedSession !== session) return [];
    return notifications.filter((n) => !n.role || n.role === currentRole);
  }, [currentRole, hydratedSession, notifications, session]);

  const unreadCount = useMemo(() => {
    return visibleNotifications.filter((n) => !n.read).length;
  }, [visibleNotifications]);

  useEffect(() => {
    if (Platform.OS === "web" || isExpoGoRuntime()) return;
    import("expo-notifications")
      .then((Notifications) => {
        if (currentSessionRef.current === session) return Notifications.setBadgeCountAsync(unreadCount);
      })
      .catch(() => undefined);
  }, [session, unreadCount]);

  useEffect(() => {
    if (!userId) {
      notificationNavigationArmedAtRef.current = Number.POSITIVE_INFINITY;
      return;
    }

    // Ignore stale native notification callbacks fired while authentication is
    // restoring or immediately after login. Fresh user taps are enabled once
    // the authenticated navigator has settled.
    notificationNavigationArmedAtRef.current = Date.now() + 1500;
  }, [session, userId]);

  const { push: guardedPush } = useNavigationGuard();

  const handleNotificationPress = useCallback(
    (notif: AppNotif) => {
      if (!isCurrentSession() || !currentRole) return;
      setNotifications((previous) =>
        previous.map((item) => item.id === notif.id ? { ...item, read: true } : item),
      );
      if (!String(notif.id).startsWith("local-")) {
        api.markNotificationRead(notif.id).catch(() => {});
      }

      const role = (notif.role || currentRole) === "provider" ? "provider" : "customer";
      const target = resolveNotificationTarget({
        type: notif.type,
        link: notif.link,
        bookingId: notif.bookingId,
        chatId: notif.chatId,
        negotiationId: notif.negotiationId,
        broadcastRequestId: notif.broadcastRequestId,
        callId: notif.callId,
        refundId: notif.refundId,
        subscriptionId: notif.subscriptionId,
        withdrawalId: notif.withdrawalId,
        ticketId: notif.ticketId,
        invoiceId: notif.invoiceId,
      }, role);
      guardedPush(target as any);
    },
    [currentRole, guardedPush, isCurrentSession],
  );

  const push = useCallback(
    (n: Omit<AppNotif, "id" | "timestamp" | "read">) => {
      if (!isCurrentSession()) return;
      const notif: AppNotif = {
        ...n,
        id: `local-${Date.now().toString()}${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        read: false,
        role: n.role || currentRole || "customer",
      };

      setNotifications((prev) => [notif, ...prev.slice(0, 99)]);
      setQueue((prev) => [...prev, notif]);
    },
    [currentRole, isCurrentSession]
  );

  const addNotification = useCallback(
    (n: {
      title: string;
      body?: string;
      message?: string;
      type: NotifType;
      data?: {
        role?: "customer" | "provider";
        bookingId?: string;
        chatId?: string;
        negotiationId?: string;
        broadcastRequestId?: string;
        callId?: string;
        refundId?: string;
        subscriptionId?: string;
        withdrawalId?: string;
        ticketId?: string;
        invoiceId?: string;
        link?: string;
      };
    }) => {
      push({
        type: n.type,
        title: n.title,
        message: n.body || n.message || "",
        role: n.data?.role || currentRole || "customer",
        bookingId: n.data?.bookingId,
        chatId: n.data?.chatId,
        negotiationId: n.data?.negotiationId,
        broadcastRequestId: n.data?.broadcastRequestId,
        callId: n.data?.callId,
        refundId: n.data?.refundId,
        subscriptionId: n.data?.subscriptionId,
        withdrawalId: n.data?.withdrawalId,
        ticketId: n.data?.ticketId,
        invoiceId: n.data?.invoiceId,
        link: n.data?.link,
      });
    },
    [push, currentRole]
  );

  useEffect(() => {
    if (hydratedSession === session && !active && queue.length > 0) {
      setActive(queue[0]);
      setQueue((prev) => prev.slice(1));
    }
  }, [active, hydratedSession, queue, session]);


  // ── Real-time in-app notification delivery via WebSocket ──
  useEffect(() => {
    if (!user || !currentRole) return;
    const off = realtime.on((message) => {
      if (!isCurrentSession()) return;
      if (message.type !== "notification:new" && message.type !== "notification:push-failed") return;
      const payload = message.payload as any;
      if (!payload?.title) return;
      const data = (payload.data && typeof payload.data === "object" ? payload.data : {}) as Record<string, unknown>;
      const type = normalizeNotificationType(payload.type, data);
      const notificationId = toStringValue(payload.id) || toStringValue(data.notificationId) || `local-realtime-${Date.now()}`;
      const title = String(payload.title);
      const body = String(payload.body || payload.message || "");
      const link = toStringValue(payload.link) || toStringValue(data.link);

      ingestNotification({
        id: notificationId,
        type,
        title,
        message: body,
        timestamp: new Date().toISOString(),
        read: false,
        role: currentRole,
        bookingId: toStringValue(data.bookingId) || toStringValue(payload.bookingId),
        chatId: toStringValue(data.chatId) || toStringValue(payload.chatId),
        negotiationId: toStringValue(data.negotiationId) || toStringValue(payload.negotiationId),
        broadcastRequestId: toStringValue(data.broadcastRequestId) || toStringValue(payload.broadcastRequestId),
        callId: toStringValue(data.callId),
        refundId: toStringValue(data.refundId),
        subscriptionId: toStringValue(data.subscriptionId),
        withdrawalId: toStringValue(data.withdrawalId),
        ticketId: toStringValue(data.ticketId),
        invoiceId: toStringValue(data.invoiceId),
        link,
      });

      const fallbackRequired =
        message.type === "notification:push-failed" || payload.nativePushExpected === false;
      if (fallbackRequired) {
        notificationService.scheduleRealtimeFallback(type, title, body, {
          notificationId,
          type,
          link,
          role: currentRole,
          ...data,
        }).catch(() => {});
      } else {
        // Web and Expo Go do not receive native remote-push audio.
        notificationService.playRealtimeFallback(type).catch(() => {});
      }
    });
    return off;
  }, [user, currentRole, ingestNotification, isCurrentSession]);

  useEffect(() => {
    let mounted = true;
    let responseSubscription: { remove: () => void } | null = null;
    let receivedSubscription: { remove: () => void } | null = null;

    (async () => {
      if (Platform.OS === "web" || isExpoGoRuntime() || authLoading) return;

      try {
        const Notifications = await import("expo-notifications");
        if (!mounted) return;

        const openResponse = (response: any) => {
          if (!mounted || !user || !currentRole) return;
          if (!isCurrentSession()) return;
          if (Date.now() < notificationNavigationArmedAtRef.current) return;

          const request = response?.notification?.request;
          const content = request?.content;
          if (!content) return;

          const responseId = String(request?.identifier || response?.actionIdentifier || "");
          if (responseId && handledResponseIdsRef.current.has(responseId)) return;
          if (responseId) handledResponseIdsRef.current.add(responseId);

          const responseData = content.data as Record<string, unknown>;
          void notificationService.acknowledgeNativeDelivery(responseData?.notificationId);
          const notif = notificationFromResponseData(
            responseData,
            currentRole,
          );
          if (!notif) return;

          handleNotificationPress({
            ...notif,
            title: content.title || notif.title,
            message: content.body || notif.message,
          });
        };

        if (user && currentRole) {
          if (!coldStartCheckedRef.current) {
            notificationNavigationArmedAtRef.current = Date.now();
          }
          receivedSubscription = Notifications.addNotificationReceivedListener((notification: any) => {
            if (!isCurrentSession()) return;
            const content = notification?.request?.content;
            if (!content) return;
            const receivedData = content.data as Record<string, unknown>;
            void notificationService.acknowledgeNativeDelivery(receivedData?.notificationId);
            const parsed = notificationFromResponseData(
              receivedData,
              currentRole,
            );
            if (!parsed) return;
            ingestNotification({
              ...parsed,
              title: content.title || parsed.title,
              message: content.body || parsed.message,
            });
          });
          responseSubscription = Notifications.addNotificationResponseReceivedListener(openResponse);
        }

        // Listen before reading the cached response so a tap during startup
        // reaches the same deduplicated handler. A retired effect leaves the
        // cached response for its replacement to consume.
        if (!coldStartCheckedRef.current) {
          const lastResponse = await Notifications.getLastNotificationResponseAsync();
          if (!mounted) return;
          coldStartCheckedRef.current = true;
          if (lastResponse) openResponse(lastResponse);
          // Clear signed-out launches as well so a later login opens Home.
          await (Notifications as any).clearLastNotificationResponseAsync?.().catch(() => undefined);
        }
      } catch {}
    })();

    return () => {
      mounted = false;
      responseSubscription?.remove();
      receivedSubscription?.remove();
    };
  }, [authLoading, currentRole, handleNotificationPress, ingestNotification, isCurrentSession, user]);

  const dismissActive = useCallback(() => {
    if (isCurrentSession()) setActive(null);
  }, [isCurrentSession]);

  const markRead = useCallback((id: string) => {
    if (!isCurrentSession()) return;
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, read: true } : n))
    );
    if (!String(id).startsWith("local-")) {
      api.markNotificationRead(id).catch(() => {});
    }
  }, [isCurrentSession]);

  const markAllRead = useCallback(() => {
    if (!isCurrentSession()) return;
    setNotifications((prev) =>
      prev.map((n) =>
        !n.role || n.role === currentRole ? { ...n, read: true } : n
      )
    );
    api.markAllNotificationsRead().catch(() => {});
  }, [currentRole, isCurrentSession]);

  const dismiss = useCallback((id: string) => {
    if (!isCurrentSession()) return;
    setNotifications((prev) => prev.filter((n) => n.id !== id));
    if (!String(id).startsWith("local-")) {
      api.deleteNotification(id).catch(() => {});
    }
  }, [isCurrentSession]);

  const clearAll = useCallback(() => {
    if (!isCurrentSession()) return;
    setNotifications((prev) =>
      prev.filter((n) => n.role && n.role !== currentRole)
    );
    api.deleteAllNotifications().catch(() => {});
  }, [currentRole, isCurrentSession]);

  const unreadMessageCount = useMemo(() => {
    return visibleNotifications.filter((n) => !n.read && n.type === "message").length;
  }, [visibleNotifications]);

  return (
    <NotifContext.Provider
      value={{
        notifications: visibleNotifications,
        unreadCount,
        unreadMessageCount,
        push,
        addNotification,
        markRead,
        markAllRead,
        dismiss,
        clearAll,
        handleNotificationPress,
      }}
    >
      {children}

      {hydratedSession === session && active && (!active.role || active.role === currentRole) ? (
        <View style={styles.overlay} pointerEvents="box-none">
          <ToastBanner
            key={active.id}
            notif={active}
            onDismiss={dismissActive}
            onPress={() => {
              dismissActive();
              handleNotificationPress(active);
            }}
          />
        </View>
      ) : null}
    </NotifContext.Provider>
  );
}

export function useNotifications() {
  const ctx = useContext(NotifContext);
  if (!ctx) {
    throw new Error("useNotifications must be used within NotificationProvider");
  }
  return ctx;
}

const createNotificationStyles = (theme: AthooTheme) => StyleSheet.create({
  overlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: 9999,
    pointerEvents: "box-none",
  },

  toast: {
    position: "absolute",
    left: 16,
    right: 16,
    gap: 4,
    backgroundColor: theme.colors.surface,
    borderRadius: 18,
    padding: 8,
    shadowColor: theme.colors.overlay,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.15,
    shadowRadius: 12,
    elevation: 12,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },

  toastRow: { flexDirection: "row", alignItems: "flex-start", gap: 4 },
  toastInner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
    minWidth: 0,
    minHeight: redesign.control.compactHeight,
  },

  toastIcon: {
    width: 34,
    height: 34,
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },

  toastBody: {
    flex: 1,
    minWidth: 0,
  },

  toastTitle: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.colors.text,
  },

  toastMsg: {
    fontSize: 12,
    color: theme.colors.textSecondary,
    lineHeight: 16,
    marginTop: 2,
  },

  toastAction: {
    minHeight: redesign.control.compactHeight,
    alignSelf: "flex-start",
    justifyContent: "center",
    paddingHorizontal: 10,
  },

  toastActionText: {
    ...theme.typography.label,
    color: theme.colors.primary,
  },

  toastClose: {
    width: redesign.control.iconButtonSize,
    height: redesign.control.iconButtonSize,
    alignItems: "center",
    justifyContent: "center",
  },
});
