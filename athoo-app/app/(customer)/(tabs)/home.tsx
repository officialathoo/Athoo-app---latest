import { Icon } from "@/components/ui/Icon";
import { router } from "expo-router";
import React, { useCallback, useEffect, useRef, useState , useMemo} from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  RefreshControl,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFocusEffect } from "expo-router";
import { AnimatedCard } from "@/components/ui/AnimatedCard";
import { ProviderCard } from "@/components/ui/ProviderCard";
import { ServiceCard } from "@/components/ui/ServiceCard";
import { PrivateImage } from "@/services/storage";
import { useAuth } from "@/context/AuthContext";
import { useLang } from "@/context/LanguageContext";
import { useNotifications } from "@/context/NotificationContext";
import { useNegotiation } from "@/context/NegotiationContext";
import { Provider } from "@/data/services";
import { useCategories } from "@/context/CategoriesContext";
import { api, realtime } from "@/services/api";
import { openSafeActionLink } from "@/services/safeLinks";
import { AppText, CustomerHomeSkeleton } from "@/components/design";
import { useTheme } from "@/context/ThemeContext";
import type { AthooTheme } from "@/design/theme";
import { redesign } from "@/design/redesign";

type ApiBanner = {
  id: string;
  title: string;
  subtitle?: string | null;
  imageUrl?: string | null;
  bgColorFrom: string;
  bgColorTo: string;
  iconName: string;
  linkType: string;
  linkTarget?: string | null;
};

type AppAnnouncement = {
  id: string;
  title: string;
  message: string;
  buttonText: string;
  buttonLink?: string | null;
  showOnce: boolean;
};

type HomeConfig = {
  locationLabel: string;
  showBroadcastCta: boolean;
  showPlatformStats: boolean;
  showTopProviders: boolean;
  showEmergencyContacts: boolean;
  maxCategories: number;
  maxProviders: number;
};

const DEFAULT_HOME_CONFIG: HomeConfig = {
  locationLabel: "Pakistan",
  showBroadcastCta: true,
  showPlatformStats: true,
  showTopProviders: true,
  showEmergencyContacts: true,
  maxCategories: 12,
  maxProviders: 4,
};

const SHOWN_ANNOUNCEMENTS_KEY = "shown_announcements";
let customerHomeLoadedThisSession = false;
let customerHomeLastLoadedAt = 0;
const HOME_BACKGROUND_REFRESH_MS = 60_000;
// Matches the maximum Top Rated provider count accepted by Admin Home settings.
const HOME_PROVIDER_FETCH_LIMIT = 12;

const HOME_CONTENT_CACHE_KEY = "athoo.admin.home.content.cache.v2";
let homeContentWrite = Promise.resolve();


export default function HomeScreen() {
  const { user } = useAuth();
  const { t, isUrdu, translate: tr, textAlign, writingDirection } = useLang();
  const localizedText = { textAlign, writingDirection } as const;
  const { unreadCount, push } = useNotifications();
  const { pendingAlerts, consumeNegAlerts } = useNegotiation();
  const { categories } = useCategories();
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === "web" ? 67 : insets.top;
  const [topProviders, setTopProviders] = useState<Provider[]>([]);
  const [platformStats, setPlatformStats] = useState<{ providerCount: number; categoryCount: number; avgRating: number } | null>(null);
  const [apiBanners, setApiBanners] = useState<ApiBanner[]>([]);
  const [announcement, setAnnouncement] = useState<AppAnnouncement | null>(null);
  const [showAnnouncement, setShowAnnouncement] = useState(false);
  const [activeBroadcasts, setActiveBroadcasts] = useState<any[]>([]);
  const [homeLoading, setHomeLoading] = useState(!customerHomeLoadedThisSession);
  const hasLoadedHomeRef = useRef(customerHomeLoadedThisSession);
  const homeRequestInFlightRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [bannersStatus, setBannersStatus] = useState<"idle" | "success" | "error">("idle");
  const [homeConfig, setHomeConfig] = useState<HomeConfig>(DEFAULT_HOME_CONFIG);
  const [emergencyContacts, setEmergencyContacts] = useState<Array<{ id: string; name: string; number: string; description?: string | null; icon: string; sortOrder: number }>>([]);

  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(HOME_CONTENT_CACHE_KEY).then((raw) => {
      if (!active || !raw) return;
      const cached = JSON.parse(raw);
      if (cached.homeConfig) setHomeConfig({ ...DEFAULT_HOME_CONFIG, ...cached.homeConfig });
      if (Array.isArray(cached.banners)) { setApiBanners(cached.banners); setBannersStatus("success"); }
      if (Array.isArray(cached.providers)) {
        setTopProviders(cached.providers);
        setHomeLoading(false);
      }
      if (cached.platformStats) setPlatformStats(cached.platformStats);
      if (Array.isArray(cached.emergencyContacts)) setEmergencyContacts(cached.emergencyContacts);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const cacheHomePart = useCallback((part: Record<string, unknown>) => {
    homeContentWrite = homeContentWrite.then(async () => {
      const currentRaw = await AsyncStorage.getItem(HOME_CONTENT_CACHE_KEY);
      const current = currentRaw ? JSON.parse(currentRaw) : {};
      await AsyncStorage.setItem(HOME_CONTENT_CACHE_KEY, JSON.stringify({ ...current, ...part, cachedAt: Date.now() }));
    }).catch(() => undefined);
  }, []);



  useEffect(() => {
    api.getAnnouncements("customer")
      .then(async res => {
        if (res.announcements.length === 0) return;
        const ann = res.announcements[0];
        // Repeating announcements must not block Home with a dark full-screen modal.
        // They remain available through normal marketing surfaces; only one-time
        // acknowledgements are presented as a modal.
        if (!ann.showOnce) return;
        try {
          const AS = (await import("@react-native-async-storage/async-storage")).default;
          const shown = await AS.getItem(SHOWN_ANNOUNCEMENTS_KEY);
          const shownIds: string[] = shown ? JSON.parse(shown) : [];
          if (!shownIds.includes(ann.id)) {
            setAnnouncement(ann);
            setShowAnnouncement(true);
          }
        } catch {
          setAnnouncement(ann);
          setShowAnnouncement(true);
        }
      })
      .catch(() => {});
  }, []);

  async function dismissAnnouncement() {
    setShowAnnouncement(false);
    if (announcement?.showOnce) {
      try {
        const AS = (await import("@react-native-async-storage/async-storage")).default;
        const shown = await AS.getItem(SHOWN_ANNOUNCEMENTS_KEY);
        const shownIds: string[] = shown ? JSON.parse(shown) : [];
        if (!shownIds.includes(announcement.id)) {
          shownIds.push(announcement.id);
          await AS.setItem(SHOWN_ANNOUNCEMENTS_KEY, JSON.stringify(shownIds));
        }
      } catch {}
    }
  }

  useEffect(() => {
    if (pendingAlerts.length === 0) return;

    const alerts = consumeNegAlerts();

    for (const alert of alerts) {
      push({
        type: "negotiation",
        title: alert.title,
        message: alert.message,
        role: "customer",
        negotiationId: alert.negotiation.id,
      });
    }
  }, [pendingAlerts, consumeNegAlerts, push]);

  const loadFocusData = useCallback(async (mode: "initial" | "refresh" | "background" = "initial") => {
    if (homeRequestInFlightRef.current) return;
    homeRequestInFlightRef.current = true;
    if (mode === "refresh") setRefreshing(true);
    else if (mode === "initial" && !hasLoadedHomeRef.current) setHomeLoading(true);
    if (mode !== "background") setHomeError(null);

    try {
      const providersRequest = api.getProviders(undefined, { limit: HOME_PROVIDER_FETCH_LIMIT, sort: "top" })
        .then((res) => {
          const next = res.providers as Provider[];
          setTopProviders(next);
          void cacheHomePart({ providers: next });
        })
        .finally(() => setHomeLoading(false));

      const [providerResult, ...otherResults] = await Promise.allSettled([
        providersRequest,
        api.getCustomerHomeConfig().then((res) => {
          const next = { ...DEFAULT_HOME_CONFIG, ...res.config };
          setHomeConfig(next);
          void cacheHomePart({ homeConfig: next });
        }),
        api.getMarketingBanners("customer").then((res) => {
          const next = Array.isArray(res.banners) ? res.banners : [];
          setApiBanners(next);
          setBannersStatus("success");
          void cacheHomePart({ banners: next });
        }).catch((error) => {
          setBannersStatus("error");
          throw error;
        }),
        api.getPlatformStats().then((data) => {
          const next = { providerCount: data.providerCount || 0, categoryCount: data.categoryCount || 0, avgRating: data.avgRating || 0 };
          setPlatformStats(next);
          void cacheHomePart({ platformStats: next });
        }),
        api.getEmergencyContacts().then((res) => {
          const next = Array.isArray(res.contacts) ? res.contacts : [];
          setEmergencyContacts(next);
          void cacheHomePart({ emergencyContacts: next });
        }),
        api.getBroadcastRequests({ status: "open" }).then((res) =>
          setActiveBroadcasts((res.requests || []).filter((request: any) => request.status === "open"))
        ),
      ]);

      if (mode !== "background") {
        if (providerResult.status === "rejected") {
          setHomeError("Could not load providers. Tap Retry to try again.");
        } else if (otherResults.filter((result) => result.status === "rejected").length >= 3) {
          setHomeError("Some home content could not be refreshed. Pull down or tap retry.");
        }
      }
      hasLoadedHomeRef.current = true;
      customerHomeLoadedThisSession = true;
      customerHomeLastLoadedAt = Date.now();
    } finally {
      homeRequestInFlightRef.current = false;
      setHomeLoading(false);
      setRefreshing(false);
    }
  }, [cacheHomePart]);

  useFocusEffect(useCallback(() => {
    if (!hasLoadedHomeRef.current) {
      void loadFocusData("initial");
      return;
    }
    if (Date.now() - customerHomeLastLoadedAt >= HOME_BACKGROUND_REFRESH_MS) {
      void loadFocusData("background");
    }
  }, [loadFocusData]));

  useEffect(() => realtime.on((message) => {
    const payload = (message.payload || {}) as Record<string, unknown>;
    if (message.type !== "admin:event" || payload.resource !== "providers" || typeof payload.providerId !== "string") return;
    setTopProviders((current) => {
      const next = current.map((provider) => provider.id === payload.providerId
        ? {
            ...provider,
            ...(typeof payload.ratePerHour === "number" ? { ratePerHour: payload.ratePerHour } : {}),
            ...(Array.isArray(payload.services) ? { services: payload.services.map(String) } : {}),
          }
        : provider);
      void cacheHomePart({ providers: next });
      return next;
    });
  }), [cacheHomePart]);

  const { fontScale } = useWindowDimensions();
  const serviceTileWidth = Math.min(144, Math.round(88 * Math.max(1, fontScale)));
  const openRequest = activeBroadcasts[0];
  const replyCount = openRequest?.responses?.filter((response: { status: string }) => response.status === "pending").length ?? 0;
  const displayBanners = apiBanners;
  const displayCategories = categories.slice(0, homeConfig.maxCategories);
  const displayProviders = topProviders.slice(0, homeConfig.maxProviders);
  const locationLabel = user?.location?.trim() || homeConfig.locationLabel || t.pakistan;

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>

      <View style={[styles.header, { paddingTop: topPad + 10, backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border }]}>
        <View style={styles.headerTop}>
          <View style={styles.headerCopy}>
            <Text accessibilityRole="header" style={[styles.greeting, localizedText]}>{t.findServices}</Text>
            <View style={styles.locationRow}>
              <Icon name="map-pin" size={14} color={theme.colors.primary} />
              <Text style={[styles.location, { color: theme.colors.textSecondary }]}>{locationLabel}</Text>
            </View>
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t.notifications}
            style={[styles.notifBtn, { backgroundColor: theme.colors.surfaceAlt }]}
            onPress={() => router.push("/(customer)/notifications")}
          >
            <Icon name="bell" size={20} color={theme.colors.text} />
            {unreadCount > 0 && (
              <View style={styles.notifBadge}>
                <Text style={styles.notifBadgeText}>
                  {unreadCount > 9 ? "9+" : unreadCount}
                </Text>
              </View>
            )}
          </Pressable>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t.searchPlaceholder}
          style={[styles.searchBar, { backgroundColor: theme.colors.background, borderColor: theme.colors.border }]}
          onPress={() => router.push("/(customer)/(tabs)/search")}
        >
          <Icon name="search" size={19} color={theme.colors.primary} />
          <Text style={[styles.searchPlaceholder, localizedText, { color: theme.colors.textMuted }]}>{t.searchPlaceholder}</Text>
          <Icon name="chevron-right" size={17} color={theme.colors.textSecondary} />
        </Pressable>
      </View>

      <ScrollView
        style={styles.scroll}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 80 }]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadFocusData("refresh")}
            tintColor={theme.colors.primary}
          />
        }

      >
        {homeLoading ? (
          <View style={styles.initialSkeletonWrap}>
            <CustomerHomeSkeleton />
          </View>
        ) : (
          <>
        {homeError ? (
          <View style={styles.homeErrorCard} accessibilityRole="alert">
            <Icon name="wifi-off" size={18} color={theme.colors.danger} />
            <Text style={[styles.homeErrorText, { color: theme.colors.text }]}>{tr(homeError)}</Text>
            <Pressable onPress={() => void loadFocusData("refresh")} accessibilityRole="button" disabled={refreshing} style={styles.retryButton}>
              <Text style={[styles.homeRetryText, { color: theme.colors.primary }]}>{tr("Retry")}</Text>
            </Pressable>
          </View>
        ) : null}
        <AnimatedCard delay={150}>
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: theme.colors.text }, isUrdu && styles.urduText]}>
                {t.services}
              </Text>
              <Pressable onPress={() => router.push("/(customer)/(tabs)/search")}>
                <Text style={[styles.seeAll, { color: theme.colors.primary }, isUrdu && styles.urduText]}>
                  {t.seeAll}
                </Text>
              </Pressable>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.servicesRow}>
              {displayCategories.map((service) => (
                <View key={service.id} style={[styles.serviceTile, { width: serviceTileWidth }]}>
                  <ServiceCard
                    service={service}
                    layout="directory"
                    onPress={() => router.push({
                      pathname: "/(customer)/service-providers",
                      params: { serviceId: service.slug || service.id },
                    })}
                  />
                </View>
              ))}
            </ScrollView>
          </View>
        </AnimatedCard>

        <View style={styles.homeActions}>
          {homeConfig.showBroadcastCta ? (
            <Pressable
              accessibilityRole="button"
              style={({ pressed }) => [styles.actionCard, styles.broadcastAction, pressed && styles.actionPressed]}
              onPress={() => router.push("/(customer)/book-service")}
            >
              <Icon name="send" size={20} color={theme.colors.primary} />
              <Text style={[styles.broadcastActionTitle, localizedText]}>{tr("Broadcast a Job")}</Text>
              <Text style={[styles.actionSubtitle, localizedText]}>{tr("Get offers from nearby providers")}</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            style={({ pressed }) => [styles.actionCard, pressed && styles.actionPressed]}
            onPress={() => router.push({
              pathname: "/(customer)/service-providers",
              params: { serviceId: "all" },
            })}
          >
            <Icon name="trending-down" size={20} color={theme.colors.primary} />
            <Text style={[styles.actionTitle, localizedText]}>{t.negotiatePrice}</Text>
            <Text style={[styles.actionSubtitle, localizedText]}>{tr("Pick a provider and discuss price")}</Text>
          </Pressable>
        </View>

        {openRequest ? (
          <Pressable
            accessibilityRole="button"
            style={styles.activeBroadcastCard}
            onPress={() => router.push({ pathname: "/(customer)/broadcast-status", params: { requestId: openRequest.id } })}
          >
            <View style={styles.activeDot} />
            <View style={styles.shortcutCopy}>
              <Text style={[styles.activeBroadcastService, localizedText]}>{openRequest.serviceLabel || tr("Broadcast Request")}</Text>
              <Text style={[styles.activeBroadcastSub, localizedText]}>
                {replyCount === 1 ? tr("One provider responded") : replyCount > 1
                  ? tr("{{count}} providers responded", { count: replyCount })
                  : tr("Waiting for providers to respond...")}
                {activeBroadcasts.length > 1 ? ` · +${activeBroadcasts.length - 1}` : ""}
              </Text>
            </View>
            <Icon name="chevron-right" size={18} color={theme.colors.primary} />
          </Pressable>
        ) : null}

        {homeConfig.showTopProviders && displayProviders.length > 0 ? (
        <AnimatedCard delay={290}>
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: theme.colors.text }, isUrdu && styles.urduText]}>
                {t.topRatedProviders}
              </Text>
              <Pressable
                onPress={() =>
                  router.push({
                    pathname: "/(customer)/service-providers",
                    params: { serviceId: "all" },
                  })
                }
              >
                <Text style={[styles.seeAll, { color: theme.colors.primary }, isUrdu && styles.urduText]}>
                  {t.seeAll}
                </Text>
              </Pressable>
            </View>
            <View style={styles.providerList}>
              {displayProviders.map((p) => (
                <ProviderCard
                  key={p.id}
                  provider={p}
                  onPress={() =>
                    router.push({
                      pathname: "/(customer)/provider-detail",
                      params: { providerId: p.id },
                    })
                  }
                />
              ))}
            </View>
          </View>
        </AnimatedCard>
        ) : null}

        {displayBanners.length > 0 ? (
          <View style={styles.section}>
            {displayBanners.map((banner, index) => {
              const serviceId = banner.linkTarget;
              const openBanner = banner.linkType === "category" && serviceId
                ? () => router.push({ pathname: "/(customer)/service-providers", params: { serviceId } })
                : banner.linkType === "booking" ? () => router.push("/(customer)/book-service") : undefined;
              return (
                <Pressable key={banner.id || index} onPress={openBanner} disabled={!openBanner}
                  accessibilityRole={openBanner ? "button" : undefined} style={styles.promotionRow}>
                  <View style={styles.promotionIcon}>
                    <PrivateImage
                      objectPath={banner.imageUrl}
                      style={styles.promotionImage}
                      fallback={<Icon name={banner.iconName || "star"} size={20} color={theme.colors.primary} />}
                    />
                  </View>
                  <View style={styles.shortcutCopy}>
                    <Text style={[styles.broadcastCTATitle, localizedText]}>{banner.title}</Text>
                    {banner.subtitle ? <Text style={[styles.broadcastCTASub, localizedText]}>{banner.subtitle}</Text> : null}
                  </View>
                  {openBanner ? <Icon name="chevron-right" size={18} color={theme.colors.primary} /> : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {homeConfig.showPlatformStats && platformStats ? (
        <AnimatedCard delay={220}>
          <View style={styles.section}>
            <View style={styles.statsRow}>
              <View style={styles.statCard}>
                <Text style={styles.statValue}>
                  {platformStats.providerCount.toLocaleString()}
                </Text>
                <Text style={[styles.statLabel, { color: theme.colors.textSecondary }, isUrdu && styles.urduText]}>
                  {t.workers}
                </Text>
              </View>
              <View style={styles.statCard}>
                <Text style={styles.statValue}>
                  {platformStats.categoryCount}
                </Text>
                <Text style={[styles.statLabel, { color: theme.colors.textSecondary }, isUrdu && styles.urduText]}>
                  {t.services}
                </Text>
              </View>
              <View style={styles.statCard}>
                <Text style={styles.statValue}>
                  {platformStats.avgRating}★
                </Text>
                <Text style={[styles.statLabel, { color: theme.colors.textSecondary }, isUrdu && styles.urduText]}>
                  {t.avgRating}
                </Text>
              </View>
            </View>
          </View>
        </AnimatedCard>
        ) : null}

        {homeConfig.showEmergencyContacts ? emergencyContacts.map((ec, idx) => (
          <AnimatedCard key={ec.id} delay={560 + idx * 60}>
            <Pressable
              style={styles.emergencyCard}
              onPress={() => Linking.openURL(`tel:${ec.number}`)}
            >
              <View style={styles.emergencyLeft}>
                <View style={styles.emergencyIcon}>
                  <Icon name={(ec.icon || "phone-call") as any} size={20} color={theme.colors.danger} />
                </View>
                <View>
                  <Text style={[styles.emergencyTitle, isUrdu && styles.urduText]}>
                    {ec.name}
                  </Text>
                  <Text style={[styles.emergencySubtitle, isUrdu && styles.urduText]}>
                    {ec.description || t.support247}
                  </Text>
                </View>
              </View>
              <Pressable
                style={styles.emergencyCallBtn}
                onPress={() => Linking.openURL(`tel:${ec.number}`)}
              >
                <Text style={[styles.emergencyCallText, isUrdu && styles.urduText]}>
                  {t.callNow}
                </Text>
              </Pressable>
            </Pressable>
          </AnimatedCard>
        )) : null}
          </>
        )}
      </ScrollView>

      {/* Announcement Popup Modal */}
      <Modal
        visible={showAnnouncement && announcement !== null}
        transparent
        animationType="fade"
        onRequestClose={dismissAnnouncement}
      >
        <View style={styles.announcementOverlay}>
          <View style={[styles.announcementCard, { backgroundColor: theme.colors.elevated }]}>
            <View style={styles.announcementHeader}>
              <View style={styles.announcementIconBg}>
                <Icon name="bell" size={22} color={theme.colors.primary} />
              </View>
              <Pressable style={[styles.announcementClose, { backgroundColor: theme.colors.surfaceAlt }]} onPress={dismissAnnouncement}>
                <Icon name="x" size={18} color={theme.colors.textSecondary} />
              </Pressable>
            </View>
            <Text style={[styles.announcementTitle, { color: theme.colors.text }]}>{announcement?.title}</Text>
            <Text style={[styles.announcementMessage, { color: theme.colors.textSecondary }]}>{announcement?.message}</Text>
            <Pressable
              style={styles.announcementBtn}
              onPress={() => {
                dismissAnnouncement();
                if (announcement?.buttonLink) {
                  void openSafeActionLink(router, announcement.buttonLink);
                }
              }}
            >
              <Text style={styles.announcementBtnText}>{announcement?.buttonText || tr("Got it")}</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const createStyles = (theme: AthooTheme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  header: {
    backgroundColor: theme.colors.surface,
    paddingHorizontal: redesign.layout.horizontalPadding,
    paddingBottom: 14,
    borderBottomWidth: redesign.visual.cardBorderWidth,
    borderBottomColor: theme.colors.border,
    ...theme.shadows.sm,
    zIndex: 10,
  },
  headerTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    marginBottom: 10,
  },
  headerCopy: { flex: 1, minWidth: 0 },
  greeting: { ...theme.typography.h2, color: theme.colors.text, letterSpacing: -0.35 },
  locationRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginTop: 3,
  },
  location: { ...theme.typography.caption, color: theme.colors.textSecondary, fontFamily: theme.typography.label.fontFamily },
  notifBtn: {
    width: Math.max(redesign.control.iconButtonSize, 48),
    height: Math.max(redesign.control.iconButtonSize, 48),
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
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
  searchBar: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.colors.input,
    borderRadius: theme.radius.md,
    paddingHorizontal: 12,
    minHeight: redesign.control.standardHeight,
    gap: 10,
    borderWidth: redesign.visual.inputBorderWidth,
    borderColor: theme.colors.border,
  },
  searchPlaceholder: { flex: 1, ...theme.typography.body, color: theme.colors.textMuted },
  scroll: { flex: 1 },
  scrollContent: { width: "100%", maxWidth: redesign.layout.maxContentWidth, alignSelf: "center", paddingBottom: 100 },
  promotionRow: {
    minHeight: 64, flexDirection: "row", alignItems: "center", gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.border, paddingVertical: 10,
  },
  promotionImage: { width: 44, height: 44, borderRadius: theme.radius.sm },
  promotionIcon: { width: 44, height: 44, borderRadius: theme.radius.sm, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.infoSoft },
  section: { paddingHorizontal: redesign.layout.horizontalPadding, paddingTop: redesign.layout.sectionGap, gap: 12 },
  sectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  sectionTitle: { ...theme.typography.h3, color: theme.colors.text },
  seeAll: { ...theme.typography.label, color: theme.colors.primary },
  servicesRow: { flexDirection: "row", gap: 8, paddingBottom: 4 },
  serviceTile: {
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface,
  },
  statsRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
  statCard: { flex: 1, minWidth: 0, paddingHorizontal: 6, alignItems: "center", gap: 4 },
  statValue: { ...theme.typography.h3, color: theme.colors.text },
  statLabel: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, textAlign: "center" },
  providerList: { gap: 8 },
  emergencyCard: {
    marginHorizontal: redesign.layout.horizontalPadding,
    marginTop: 14,
    backgroundColor: theme.colors.dangerSoft,
    borderRadius: theme.radius.xl,
    padding: 18,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderWidth: 1,
    borderColor: theme.colors.danger + "30",
  },
  emergencyLeft: { flexDirection: "row", alignItems: "center", gap: 12 },
  emergencyIcon: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: theme.colors.danger + "15",
    alignItems: "center",
    justifyContent: "center",
  },
  emergencyTitle: { fontSize: 14, fontWeight: "800", color: theme.colors.danger },
  emergencySubtitle: {
    fontSize: 11,
    color: theme.colors.textSecondary,
    marginTop: 2,
  },
  emergencyCallBtn: {
    backgroundColor: theme.colors.danger,
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 20,
  },
  emergencyCallText: { fontSize: 13, fontWeight: "700", color: theme.colors.onBrand },
  homeErrorCard: {
    marginHorizontal: redesign.layout.horizontalPadding,
    marginTop: 10,
    padding: 14,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.danger + "35",
    backgroundColor: theme.colors.danger + "0D",
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  homeErrorText: {
    flex: 1,
    color: theme.colors.text,
    fontSize: 12,
    lineHeight: 17,
  },
  retryButton: { minHeight: 48, minWidth: 48, justifyContent: "center", alignItems: "center" },
  homeRetryText: { color: theme.colors.primary, fontSize: 12, fontWeight: "800" },
  urduText: {
    fontFamily: "System",
    writingDirection: "rtl",
    textAlign: "right",
  },

  activeBroadcastCard: {
    marginHorizontal: redesign.layout.horizontalPadding, marginTop: 12, flexDirection: "row",
    padding: 12, alignItems: "center", minHeight: 56, gap: 10, borderRadius: theme.radius.sm,
    backgroundColor: theme.colors.infoSoft,
  },
  activeDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.success },
  activeBroadcastService: { ...theme.typography.bodyStrong, color: theme.colors.text },
  activeBroadcastSub: { ...theme.typography.caption, color: theme.colors.textSecondary },

  homeActions: { flexDirection: "row", gap: 10, marginHorizontal: redesign.layout.horizontalPadding, marginTop: 12 },
  actionCard: {
    flex: 1,
    minWidth: 0,
    minHeight: 112,
    gap: 5,
    padding: 12,
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surface,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  broadcastAction: { backgroundColor: theme.colors.infoSoft, borderColor: theme.colors.primary },
  actionPressed: { opacity: 0.78 },
  actionTitle: { ...theme.typography.bodyStrong, color: theme.colors.text },
  broadcastActionTitle: { ...theme.typography.bodyStrong, color: theme.colors.primary },
  actionSubtitle: { ...theme.typography.caption, color: theme.colors.textSecondary },
  shortcutCopy: { flex: 1, minWidth: 0, gap: 4 },
  broadcastCTATitle: { ...theme.typography.bodyStrong, color: theme.colors.primary },
  broadcastCTASub: { ...theme.typography.caption, color: theme.colors.textSecondary },

  announcementOverlay: {
    flex: 1,
    backgroundColor: theme.colors.overlay,
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  announcementCard: {
    backgroundColor: theme.colors.elevated,
    borderRadius: theme.radius.xl,
    padding: 20,
    width: "100%",
    maxWidth: 400,
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.border,
    ...theme.shadows.md,
    gap: 12,
  },
  announcementHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  announcementIconBg: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: theme.colors.primary + "15",
    alignItems: "center",
    justifyContent: "center",
  },
  announcementClose: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  announcementTitle: {
    ...theme.typography.h3,
    color: theme.colors.text,
  },
  announcementMessage: {
    ...theme.typography.body,
    color: theme.colors.textSecondary,
  },
  announcementBtn: {
    backgroundColor: theme.colors.primary,
    borderRadius: theme.radius.md,
    minHeight: redesign.control.standardHeight,
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
  },
  announcementBtnText: {
    color: theme.colors.onBrand,
    fontWeight: "700",
    fontSize: 15,
  },

  initialSkeletonWrap: {
    paddingHorizontal: redesign.layout.horizontalPadding,
    paddingTop: 18,
    paddingBottom: 8,
  },
});
