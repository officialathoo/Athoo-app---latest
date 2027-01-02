import { MarketingBannerCard, type MarketingBanner } from "@/components/marketing/MarketingBannerCard";
import { Icon } from "@/components/ui/Icon";
import { router, useFocusEffect } from "expo-router";
import React, { useCallback, useEffect, useRef, useState , useMemo} from "react";
import {
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  RefreshControl,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BookingCard } from "@/components/ui/BookingCard";
import { useAuth } from "@/context/AuthContext";
import { useBookings } from "@/context/BookingContext";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import { redesign } from "@/design/redesign";
import { radius } from "@/design/tokens";
import type { AthooTheme } from "@/design/theme";
import { useNotifications } from "@/context/NotificationContext";
import { useNegotiation } from "@/context/NegotiationContext";
import { useBroadcast } from "@/context/BroadcastContext";
import { api, realtime } from "@/services/api";
import { apiErrorToMessage } from "@/lib/apiError";

const PROVIDER_DASHBOARD_BACKGROUND_REFRESH_MS = 60_000;

export default function ProviderDashboard() {
  const { user, refreshUser } = useAuth();
  const { getMyBookings, pendingAlerts, consumeAlerts } = useBookings();
  const { pendingAlerts: negAlerts, consumeNegAlerts } = useNegotiation();
  const { t, translate: tr, textAlign, writingDirection, formatCurrency, formatNumber } = useLang();
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const localizedText = { textAlign, writingDirection } as const;
  const { push, unreadCount } = useNotifications();
  const { openBroadcastCount, latestBroadcast, dismissLatestBroadcast } = useBroadcast();
  const [broadcastPopup, setBroadcastPopup] = useState<any>(null);
  const prevBroadcastId = useRef<string | null>(null);
  const [dashboard, setDashboard] = useState<any>(null);
  const [dashboardLoading, setDashboardLoading] = useState(true);
  const [dashboardRefreshing, setDashboardRefreshing] = useState(false);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const dashboardRequestInFlightRef = useRef(false);
  const dashboardLoadedRef = useRef(false);
  const dashboardLastLoadedAtRef = useRef(0);

  const loadDashboard = useCallback(async (
    mode: "initial" | "refresh" | "background" | "event" = "initial"
  ) => {
    if (dashboardRequestInFlightRef.current) return;

    dashboardRequestInFlightRef.current = true;
    if (mode === "refresh") {
      setDashboardRefreshing(true);
    } else if (mode === "initial" && !dashboardLoadedRef.current) {
      setDashboardLoading(true);
    }

    if (mode === "initial" || mode === "refresh") {
      setDashboardError(null);
    }

    try {
      const response = await api.getProviderDashboard();
      setDashboard(response.dashboard);
      dashboardLoadedRef.current = true;
      dashboardLastLoadedAtRef.current = Date.now();

      if (typeof response.dashboard?.provider?.isAvailable === "boolean") {
        setIsAvailable(response.dashboard.provider.isAvailable);
      }
    } catch (error: any) {
      if (mode === "initial" || mode === "refresh") {
        setDashboardError(
          apiErrorToMessage(
            error,
            "Could not load provider dashboard. Please try again."
          )
        );
      }
    } finally {
      dashboardRequestInFlightRef.current = false;
      setDashboardLoading(false);
      setDashboardRefreshing(false);
    }
  }, []);

  const [banners, setBanners] = useState<MarketingBanner[]>([]);
  useFocusEffect(useCallback(() => {
    let active = true;
    void api.getMarketingBanners("provider").then(({ banners: next }) => {
      if (active) setBanners(Array.isArray(next) ? next : []);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []));

  useFocusEffect(useCallback(() => {
    if (!dashboardLoadedRef.current) {
      void loadDashboard("initial");
      return;
    }

    if (
      Date.now() - dashboardLastLoadedAtRef.current >=
      PROVIDER_DASHBOARD_BACKGROUND_REFRESH_MS
    ) {
      void loadDashboard("background");
    }
  }, [loadDashboard]));

  useEffect(() => {
    if (latestBroadcast && latestBroadcast.id !== prevBroadcastId.current) {
      prevBroadcastId.current = latestBroadcast.id;
      setBroadcastPopup(latestBroadcast);
    }
  }, [latestBroadcast]);

  useEffect(() => {
    if (pendingAlerts.length > 0) {
      const alerts = consumeAlerts();
      for (const alert of alerts) {
        push({
          type: alert.type === "booking" ? "booking" : "success",
          title: alert.title,
          message: alert.message,
          role: "provider",
          bookingId: alert.booking.id,
        });
      }
    }

    if (negAlerts.length > 0) {
      const alerts = consumeNegAlerts();
      for (const alert of alerts) {
        push({
          type: "negotiation",
          title: alert.title,
          message: alert.message,
          role: "provider",
          negotiationId: alert.negotiation.id,
        });
      }
    }
  }, [pendingAlerts, negAlerts, consumeAlerts, consumeNegAlerts, push]);

  const [isAvailable, setIsAvailable] = useState(user?.isAvailable !== false);

  useEffect(() => {
    setIsAvailable(user?.isAvailable !== false);
  }, [user?.isAvailable]);


  useEffect(() => {
    const off = realtime.on((event: any) => {
      if (event?.type === "provider:availability") {
        const next = event?.payload?.isAvailable;
        if (typeof next === "boolean") {
          setIsAvailable(next);
          refreshUser().catch(() => undefined);
          loadDashboard("event").catch(() => undefined);
        }
      }
      if (event?.type === "booking:updated" && event?.payload?.booking?.providerId === user?.id) {
        const status = String(event.payload.booking.status || "");
        if (["accepted", "on_the_way", "arrived", "started", "in_progress"].includes(status)) {
          setIsAvailable(false);
          refreshUser().catch(() => undefined);
          loadDashboard("event").catch(() => undefined);
        }
        if (["completed", "cancelled"].includes(status)) {
          setIsAvailable(true);
          refreshUser().catch(() => undefined);
          loadDashboard("event").catch(() => undefined);
        }
      }
    });
    return off;
  }, [user?.id, refreshUser, loadDashboard]);

  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === "web" ? 67 : insets.top;

  const allBookings = user ? getMyBookings(user.id, "provider") : [];
  const pending = allBookings.filter((b) => b.status === "pending");
  const active = allBookings.filter(
    (b) => ["accepted", "on_the_way", "arrived", "started", "in_progress"].includes(String(b.status))
  );
  const completed = allBookings.filter((b) => b.status === "completed");

  const summary = dashboard?.summary || {};
  const totalJobs = Number(summary.totalJobs ?? allBookings.length);
  const pendingJobs = Number(summary.pendingJobs ?? pending.length);
  const completedJobs = Number(summary.completedJobs ?? completed.length);
  const totalEarnings = Number(summary.netEarnings ?? completed.reduce((sum, b) => sum + (b.providerAmount || b.price || 0), 0));
  const weekBars: { label: string; amount: number }[] = Array.isArray(dashboard?.week) && dashboard.week.length
    ? dashboard.week
    : [];
  const maxBarAmt = Math.max(...weekBars.map((b) => Number(b.amount || 0)), 1);
  const completionRate = Number(summary.completionRate ?? (allBookings.length > 0 ? Math.round((completed.length / allBookings.length) * 100) : 0));

  return (
    <View style={[styles.container, { paddingTop: topPad, backgroundColor: theme.colors.background }]}>
      {/* Broadcast New Job Popup */}
      <Modal visible={!!broadcastPopup} transparent animationType="fade" statusBarTranslucent onRequestClose={() => { setBroadcastPopup(null); dismissLatestBroadcast(); }}>
        <View style={styles.popupOverlay}>
          <ScrollView style={styles.popupCard} contentContainerStyle={styles.popupContent} accessibilityViewIsModal>
            <View style={styles.popupIconRow}>
              <View style={styles.popupIconBg}>
                <Icon name="radio" size={22} color={theme.colors.primary} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.popupTitle, localizedText]}>{tr("New Broadcast Job!")}</Text>
                <Text style={[styles.popupSub, localizedText]}>{broadcastPopup?.serviceLabel ?? tr("Service request")}</Text>
              </View>
            </View>
            {broadcastPopup?.address ? (
              <View style={styles.popupRow}>
                <Icon name="map-pin" size={13} color={theme.colors.primary} />
                <Text style={[styles.popupRowText, localizedText]}>{broadcastPopup.address}</Text>
              </View>
            ) : null}
            {broadcastPopup?.scheduledDate ? (
              <View style={styles.popupRow}>
                <Icon name="calendar" size={13} color={theme.colors.primary} />
                <Text style={[styles.popupRowText, localizedText]}>{broadcastPopup.scheduledDate} · {broadcastPopup.scheduledTime}</Text>
              </View>
            ) : null}
            {broadcastPopup?.customerOffer ? (
              <View style={styles.popupRow}>
                <Icon name="dollar-sign" size={13} color={theme.colors.primary} />
                <Text style={[styles.popupRowText, localizedText, { color: theme.colors.text, fontWeight: "700" }]}>
                  {tr("Customer Offer")}: {formatCurrency(Number(broadcastPopup.customerOffer))}
                </Text>
              </View>
            ) : null}
            <View style={styles.popupBtns}>
              <Pressable
                style={styles.popupDismiss}
                accessibilityRole="button"
                onPress={() => { setBroadcastPopup(null); dismissLatestBroadcast(); }}
              >
                <Text style={styles.popupDismissText}>{tr("Dismiss")}</Text>
              </Pressable>
              <Pressable
                style={styles.popupView}
                accessibilityRole="button"
                onPress={() => {
                  setBroadcastPopup(null);
                  dismissLatestBroadcast();
                  router.push("/(provider)/broadcast-jobs" as any);
                }}
              >
                <Text style={styles.popupViewText}>{tr("View Job")}</Text>
              </Pressable>
            </View>
          </ScrollView>
        </View>
      </Modal>

      <View style={[styles.header, { backgroundColor: theme.colors.brandHero, borderBottomColor: theme.colors.brandAccent }]}>
        <View style={styles.headerCopy}>
          <Text accessibilityRole="header" style={[styles.greeting, localizedText]}>{t.dashboard}</Text>
          <Text style={[styles.subGreeting, localizedText]}>{user?.name}</Text>
        </View>

        <Pressable
          style={styles.notifBtn}
          accessibilityRole="button"
          accessibilityLabel={t.notifications}
          onPress={() => router.push("/(provider)/notifications")}
        >
          <Icon name="bell" size={20} color={theme.colors.brandHeroText} />
          {unreadCount > 0 && (
            <View style={styles.notifBadge}>
              <Text style={styles.notifBadgeText}>
                {unreadCount > 9 ? "9+" : unreadCount}
              </Text>
            </View>
          )}
        </Pressable>
      </View>

      <ScrollView
        style={styles.scroll}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 80 }]}
        refreshControl={<RefreshControl refreshing={dashboardRefreshing} onRefresh={() => void loadDashboard("refresh")} />}
      >
        {dashboardError ? (
          <Pressable style={styles.dashboardError} onPress={() => void loadDashboard("refresh")} accessibilityRole="button" testID="provider-dashboard-retry">
            <Icon name="alert-circle" size={16} color={theme.colors.danger} />
            <Text style={styles.dashboardErrorText}>{tr(dashboardError)}. {tr("Tap to retry.")}</Text>
          </Pressable>
        ) : null}
        {banners.map((banner) => <MarketingBannerCard key={banner.id} banner={banner} audience="provider" />)}
        <View style={styles.statusCard}>
          <View style={styles.statusLeft}>
            <View
              style={[
                styles.onlineDot,
                { backgroundColor: isAvailable ? theme.colors.success : theme.colors.danger },
              ]}
            />
            <View style={styles.statusCopy}>
              <Text style={[styles.statusText, localizedText]}>
                {isAvailable ? t.availableForJobs : t.notAvailable}
              </Text>
              <Text style={[styles.statusSub, localizedText]}>
                {isAvailable ? t.customersCanBook : t.wontReceive}
              </Text>
            </View>
          </View>
          <Switch
            value={isAvailable}
            accessibilityLabel={t.availableForJobs}
            disabled={active.length > 0 && isAvailable === false}
            onValueChange={async (val) => {
              try {
                if (val && active.length > 0) {
                  Alert.alert("Busy on active job", `You are currently busy on job #${String(active[0]?.publicId || active[0]?.id || "current").slice(-10)}. Complete this job before going available.`);
                  return;
                }
                const res: any = await api.updateAvailability(val);
                const next = !!res?.user?.isAvailable;
                setIsAvailable(next);
                await refreshUser();
                await loadDashboard("event");
              } catch (e: any) {
                setIsAvailable(user?.isAvailable !== false);
                Alert.alert("Availability", apiErrorToMessage(e, "You cannot turn available while busy on an active job."));
              }
            }}
            trackColor={{
              false: theme.colors.border,
              true: theme.colors.primaryPressed,
            }}
          />
        </View>

        {/* Broadcast Jobs Banner */}
        <Pressable
          style={styles.broadcastBanner}
          accessibilityRole="button"
          onPress={() => router.push("/(provider)/broadcast-jobs" as any)}
        >
          <View style={styles.broadcastBannerLeft}>
            <View style={styles.broadcastBannerIcon}>
              <Icon name="radio" size={20} color={theme.colors.brandAccentInk} />
            </View>
            <View style={styles.statusCopy}>
              <Text style={[styles.broadcastBannerTitle, localizedText]}>{t.nearbyJobRequests}</Text>
              {openBroadcastCount > 0 ? (
                <Text style={[styles.broadcastBannerSub, localizedText]}>
                  {openBroadcastCount === 1
                    ? tr("One open request nearby")
                    : tr("{{count}} open requests nearby", { count: formatNumber(openBroadcastCount) })}
                </Text>
              ) : null}
            </View>
          </View>
          <Icon name={writingDirection === "rtl" ? "chevron-left" : "chevron-right"} size={18} color={theme.colors.brandHeroText} />
        </Pressable>

        {pending.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>
              {t.newRequests} ({pending.length})
            </Text>
            {pending.slice(0, 2).map((b, i) => (
              <BookingCard
                key={`${b.id}-${i}`}
                booking={b}
                role="provider"
                onPress={() =>
                  router.push({
                    pathname: "/(provider)/job-detail",
                    params: { bookingId: b.id },
                  })
                }
              />
            ))}
          </View>
        )}

        {active.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t.activeJobs}</Text>
            {active.map((b, i) => (
              <BookingCard
                key={`${b.id}-${i}`}
                booking={b}
                role="provider"
                onPress={() =>
                  router.push({
                    pathname: "/(provider)/job-detail",
                    params: { bookingId: b.id },
                  })
                }
              />
            ))}
          </View>
        )}

        {allBookings.length === 0 && (
          <View style={styles.empty}>
            <View style={styles.emptyIcon}>
              <Icon name="briefcase" size={32} color={theme.colors.textMuted} />
            </View>
            <Text style={styles.emptyTitle}>{t.noJobsYet}</Text>
            <Text style={styles.emptySubtitle}>{t.noJobsYetSub}</Text>
          </View>
        )}

        <View style={styles.statsGrid}>
          <View style={styles.statCard}>
            <Text style={styles.statVal}>
              {dashboardLoading ? "—" : totalJobs}
            </Text>
            <Text style={styles.statLabel}>{t.totalJobs}</Text>
          </View>
          <View style={styles.statCard}>
            <Text style={styles.statVal}>
              {dashboardLoading ? "—" : pendingJobs}
            </Text>
            <Text style={styles.statLabel}>{t.pendingJobs}</Text>
          </View>
          <View style={styles.statCard}>
            <Text style={styles.statVal}>
              {dashboardLoading ? "—" : completedJobs}
            </Text>
            <Text style={styles.statLabel}>{t.done}</Text>
          </View>
          <View style={styles.statCard}>
            <Text style={styles.statVal}>
              {dashboardLoading ? "—" : formatCurrency(totalEarnings)}
            </Text>
            <Text style={styles.statLabel}>{t.earned}</Text>
          </View>
        </View>

        {/* 7-day earnings chart */}
        <View style={styles.earningsChart}>
          <View style={styles.chartHeader}>
            <Text style={styles.chartTitle}>Earnings This Week</Text>
            <Text style={styles.chartTotal}>
              {weekBars.reduce((sum, day) => sum + Number(day.amount || 0), 0) > 0 ? `Rs. ${weekBars.reduce((sum, day) => sum + Number(day.amount || 0), 0).toLocaleString("en-PK")}` : "Rs. 0"} this week
            </Text>
          </View>
          <View style={styles.chartBars}>
            {(weekBars.length ? weekBars : ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].map(label => ({ label, amount: 0 }))).map((bar, i) => {
              const pct = Math.max(0.04, bar.amount / maxBarAmt);
              const isToday = i === 6;
              return (
                <View key={bar.label} style={styles.chartBarCol}>
                  <Text style={styles.chartBarAmt}>
                    {bar.amount > 0 ? `${Math.round(bar.amount / 1000)}k` : ""}
                  </Text>
                  <View style={styles.chartBarTrack}>
                    <View style={[styles.chartBarFill, { height: `${pct * 100}%` as any, backgroundColor: isToday ? theme.colors.primary : theme.colors.primary + "55" }]} />
                  </View>
                  <Text style={[styles.chartBarLabel, isToday && { color: theme.colors.primary, fontWeight: "700" }]}>{bar.label}</Text>
                </View>
              );
            })}
          </View>
        </View>

        <View style={styles.performanceCard}>
          <Text style={styles.perfTitle}>{t.yourPerformance}</Text>
          <View style={styles.perfRow}>
            <Icon name="star" size={16} color={theme.colors.accent} />
            <Text style={styles.perfLabel}>Avg Rating</Text>
            <Text style={styles.perfVal}>{user?.rating || "N/A"}</Text>
          </View>
          <View style={styles.perfRow}>
            <Icon name="check-circle" size={16} color={theme.colors.success} />
            <Text style={styles.perfLabel}>Completion Rate</Text>
            <Text style={styles.perfVal}>{completionRate}%</Text>
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

const createStyles = (theme: AthooTheme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  dashboardError: {
    marginBottom: redesign.layout.cardGap,
    padding: 12,
    borderRadius: radius.md,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: theme.colors.dangerSoft,
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.danger + "30",
  },
  dashboardErrorText: { flex: 1, color: theme.colors.danger, fontSize: 12, fontWeight: "600" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: redesign.layout.horizontalPadding,
    paddingTop: 12,
    paddingBottom: 10,
    backgroundColor: theme.colors.surface,
    borderBottomWidth: 3,
    borderBottomColor: theme.colors.border,
    ...theme.shadows.sm,
  },
  headerCopy: { flex: 1, minWidth: 0 },
  greeting: { ...theme.typography.h1, color: theme.colors.brandHeroText },
  subGreeting: {
    fontSize: 13,
    color: theme.colors.brandHeroMuted,
    marginTop: 2,
  },
  notifBtn: {
    width: redesign.control.iconButtonSize,
    height: redesign.control.iconButtonSize,
    borderRadius: radius.md,
    backgroundColor: theme.colors.brandHeroControl,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.brandHeroMuted,
  },
  notifBadge: {
    position: "absolute",
    top: 6,
    right: 6,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: theme.colors.danger,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 3,
  },
  notifBadgeText: {
    fontSize: 9,
    color: theme.colors.onBrand,
    fontWeight: "800",
  },
  scroll: { flex: 1 },
  scrollContent: {
    paddingHorizontal: redesign.layout.horizontalPadding,
    paddingTop: redesign.layout.cardGap,
    paddingBottom: 100,
    gap: redesign.layout.cardGap,
    width: "100%",
    maxWidth: redesign.layout.maxContentWidth,
    alignSelf: "center",
  },
  statusCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: radius.lg,
    padding: redesign.layout.cardGap,
    gap: 8,
    backgroundColor: theme.colors.surface,
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.border,
  },
  statusLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  statusCopy: { flex: 1, minWidth: 0 },
  onlineDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  statusText: { ...theme.typography.bodyStrong, color: theme.colors.text },
  statusSub: {
    ...theme.typography.caption,
    color: theme.colors.textSecondary,
    marginTop: 1,
  },
  statsGrid: { flexDirection: "row", flexWrap: "wrap", rowGap: 4, backgroundColor: theme.colors.surface, borderRadius: radius.md, paddingVertical: 6, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border },
  statCard: { flex: 1, minWidth: "45%", padding: 10, alignItems: "center", gap: 4 },
  statVal: { ...theme.typography.h3, color: theme.colors.brandHeading, textAlign: "center" },
  statLabel: {
    fontSize: 11,
    fontWeight: "600",
    color: theme.colors.textSecondary,
  },
  section: { gap: 4 },
  sectionTitle: {
    fontSize: 15,
    fontWeight: "800",
    color: theme.colors.text,
    marginBottom: 8,
  },
  empty: {
    alignItems: "center",
    paddingVertical: 32,
    gap: 10,
    backgroundColor: theme.colors.surface,
    borderRadius: radius.lg,
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.border,
    ...theme.shadows.sm,
  },
  emptyIcon: {
    width: 60,
    height: 60,
    borderRadius: radius.lg,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyTitle: { fontSize: 17, fontWeight: "700", color: theme.colors.text },
  emptySubtitle: {
    fontSize: 13,
    color: theme.colors.textSecondary,
    textAlign: "center",
    paddingHorizontal: 30,
  },
  performanceCard: {
    backgroundColor: theme.colors.surface,
    borderRadius: radius.lg,
    padding: redesign.layout.fieldGap,
    gap: 10,
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.border,
    ...theme.shadows.sm,
  },
  perfTitle: { fontSize: 15, fontWeight: "700", color: theme.colors.text },
  perfRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  perfLabel: {
    flex: 1,
    fontSize: 13,
    color: theme.colors.textSecondary,
  },
  perfVal: { fontSize: 14, fontWeight: "700", color: theme.colors.text },

  earningsChart: {
    backgroundColor: theme.colors.surface,
    borderRadius: radius.lg,
    padding: redesign.layout.fieldGap,
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.border,
    ...theme.shadows.sm,
  },
  chartHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 10},
  chartTitle: { fontSize: 14, fontWeight: "700", color: theme.colors.text },
  chartTotal: { fontSize: 13, fontWeight: "700", color: theme.colors.primary },
  chartBars: { flexDirection: "row", alignItems: "flex-end", gap: 6, height: 80 },
  chartBarCol: { flex: 1, alignItems: "center", gap: 4 },
  chartBarAmt: { fontSize: 9, color: theme.colors.textSecondary, fontWeight: "600", height: 12, textAlign: "center" },
  chartBarTrack: { flex: 1, width: "100%", backgroundColor: theme.colors.surfaceAlt, borderRadius: 4, overflow: "hidden", justifyContent: "flex-end" },
  chartBarFill: { width: "100%", borderRadius: 4 },
  chartBarLabel: { fontSize: 10, color: theme.colors.textSecondary, fontWeight: "500" },
  broadcastBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: theme.colors.brandHero,
    borderRadius: radius.lg,
    gap: 8,
    padding: redesign.layout.cardGap,
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.brandHero,
  },
  broadcastBannerLeft: { flexDirection: "row", alignItems: "center", gap: 12, flex: 1, minWidth: 0 },
  broadcastBannerIcon: {
    width: redesign.control.compactHeight,
    height: redesign.control.compactHeight,
    borderRadius: radius.md,
    backgroundColor: theme.colors.brandAccent,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  broadcastBannerTitle: { ...theme.typography.bodyStrong, color: theme.colors.brandHeroText },
  broadcastBannerSub: { ...theme.typography.caption, color: theme.colors.brandHeroMuted, marginTop: 2 },

  popupOverlay: {
    flex: 1,
    backgroundColor: theme.colors.overlay,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  popupCard: {
    backgroundColor: theme.colors.surface,
    borderRadius: radius.xl,
    width: "100%",
    maxWidth: 520,
    maxHeight: "90%",
    flexGrow: 0,
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.border,
    ...theme.shadows.md,
  },
  popupContent: { padding: redesign.layout.fieldGap, gap: redesign.layout.cardGap },
  popupIconRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  popupIconBg: {
    width: redesign.control.iconButtonSize,
    height: redesign.control.iconButtonSize,
    borderRadius: radius.md,
    backgroundColor: theme.colors.infoSoft,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  popupTitle: { fontSize: 17, fontWeight: "800", color: theme.colors.text },
  popupSub: { fontSize: 13, color: theme.colors.textSecondary, marginTop: 2 },
  popupRow: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  popupRowText: { flex: 1, fontSize: 13, color: theme.colors.textSecondary, lineHeight: 18 },
  popupBtns: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 },
  popupDismiss: {
    flexGrow: 1,
    flexBasis: 104,
    minWidth: 0,
    padding: 8,
    minHeight: redesign.control.standardHeight,
    borderRadius: radius.md,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.border,
  },
  popupDismissText: { ...theme.typography.label, color: theme.colors.textSecondary, textAlign: "center" },
  popupView: {
    flexGrow: 1,
    flexBasis: 104,
    minWidth: 0,
    padding: 8,
    minHeight: redesign.control.standardHeight,
    borderRadius: radius.md,
    backgroundColor: theme.colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  popupViewText: { ...theme.typography.label, color: theme.dark ? theme.colors.onLight : theme.colors.onBrand, textAlign: "center" },
});
