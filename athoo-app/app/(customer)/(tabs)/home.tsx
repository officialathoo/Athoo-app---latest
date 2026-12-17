import { Icon } from "@/components/ui/Icon";
import { LinearGradient } from "expo-linear-gradient";
import { router } from "expo-router";
import React, { useCallback, useEffect, useRef, useState , useMemo} from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  Animated,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  Easing,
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
import { CustomerHomeSkeleton } from "@/components/design";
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
  const pulseAnim = useRef(new Animated.Value(1)).current;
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
  const [homeConfig, setHomeConfig] = useState<HomeConfig>(DEFAULT_HOME_CONFIG);
  const [emergencyContacts, setEmergencyContacts] = useState<Array<{ id: string; name: string; number: string; description?: string | null; icon: string; sortOrder: number }>>([]);

  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(HOME_CONTENT_CACHE_KEY).then((raw) => {
      if (!active || !raw) return;
      const cached = JSON.parse(raw);
      if (cached.homeConfig) setHomeConfig({ ...DEFAULT_HOME_CONFIG, ...cached.homeConfig });
      if (Array.isArray(cached.banners)) setApiBanners(cached.banners);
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

  const hasActiveBroadcast = activeBroadcasts.length > 0;
  useFocusEffect(useCallback(() => {
    if (!hasActiveBroadcast) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, { toValue: 0.3, duration: 700, useNativeDriver: true, isInteraction: false, easing: Easing.inOut(Easing.ease) }),
        Animated.timing(pulseAnim, { toValue: 1, duration: 700, useNativeDriver: true, isInteraction: false, easing: Easing.inOut(Easing.ease) }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [hasActiveBroadcast, pulseAnim]));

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
      const cacheUpdate: Record<string, unknown> = {};
      const results = await Promise.allSettled([
        api.getCustomerHomeConfig().then((res) => { const next = { ...DEFAULT_HOME_CONFIG, ...res.config }; setHomeConfig(next); cacheUpdate.homeConfig = next; }),
        api.getMarketingBanners("customer").then((res) => {
          const next = Array.isArray(res.banners) ? res.banners : [];
          setApiBanners(next);
          cacheUpdate.banners = next;
        }),
        api.getProviders(undefined, { limit: HOME_PROVIDER_FETCH_LIMIT, sort: "top" }).then((res) => {
          const next = res.providers as Provider[];
          setTopProviders(next);
          cacheUpdate.providers = next;
        }).finally(() => setHomeLoading(false)),
        api.getPlatformStats().then((data) => {
          const next = { providerCount: data.providerCount || 0, categoryCount: data.categoryCount || 0, avgRating: data.avgRating || 0 };
          setPlatformStats(next);
          cacheUpdate.platformStats = next;
        }),
        api.getEmergencyContacts().then((res) => {
          const next = Array.isArray(res.contacts) ? res.contacts : [];
          setEmergencyContacts(next);
          cacheUpdate.emergencyContacts = next;
        }),
        api.getBroadcastRequests({ status: "open" }).then((res) =>
          setActiveBroadcasts((res.requests || []).filter((request: any) => request.status === "open"))
        ),
      ]);

      if (Object.keys(cacheUpdate).length > 0) void cacheHomePart(cacheUpdate);
      const failures = results.filter((result) => result.status === "rejected").length;
      if (failures >= 3 && mode !== "background") {
        setHomeError("Some home content could not be refreshed. Pull down or tap retry.");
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

  const firstName = user?.name?.split(" ")[0] || tr("there");
  const displayBanners = apiBanners;
  const displayCategories = categories.slice(0, homeConfig.maxCategories);
  const displayProviders = topProviders.slice(0, homeConfig.maxProviders);
  const locationLabel = user?.location?.trim() || homeConfig.locationLabel || t.pakistan;

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>

      <View style={[styles.header, { paddingTop: topPad + 10, backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border }]}>
        <View style={styles.headerTop}>
          <View style={styles.headerIdentity}>
            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.82} style={[styles.greeting, localizedText, { color: theme.colors.text }]}>{tr("Hello, {{name}} 👋", { name: firstName })}</Text>
            <View style={styles.locationRow}>
              <Icon name="map-pin" size={13} color={theme.colors.secondary} />
              <Text numberOfLines={1} style={[styles.location, { color: theme.colors.textSecondary }]}>{locationLabel}</Text>
            </View>
          </View>

          <Pressable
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
          style={[styles.searchBar, { backgroundColor: theme.colors.background, borderColor: theme.colors.border }]}
          onPress={() => router.push("/(customer)/(tabs)/search")}
        >
          <View style={[styles.searchIconBg, { backgroundColor: theme.colors.surfaceAlt }]}>
            <Icon name="search" size={16} color={theme.colors.primary} />
          </View>
          <Text style={[styles.searchPlaceholder, localizedText, { color: theme.colors.textMuted }]}>{t.searchPlaceholder}</Text>
          <View style={[styles.filterBtn, { backgroundColor: theme.colors.surfaceAlt }]}>
            <Icon name="sliders" size={15} color={theme.colors.primary} />
          </View>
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
            <Pressable onPress={() => void loadFocusData("refresh")} accessibilityRole="button">
              <Text style={[styles.homeRetryText, { color: theme.colors.primary }]}>{tr("Retry")}</Text>
            </Pressable>
          </View>
        ) : null}
        {displayBanners.length > 0 ? (
        <View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.bannerScroll}
          >
            {displayBanners.map((b, i) => (
              <Pressable
                key={b.id || i}
                onPress={() => {
                  if (b.linkType === "category" && b.linkTarget) {
                    router.push({
                      pathname: "/(customer)/service-providers",
                      params: { serviceId: b.linkTarget },
                    });
                  } else if (b.linkType === "booking") {
                    router.push("/(customer)/book-service" as any);
                  }
                }}
              >
                <LinearGradient
                  colors={[b.bgColorFrom, b.bgColorTo] as [string, string]}
                  style={styles.banner}
                  start={{ x: 0, y: 0 }}
                  end={{ x: 1, y: 1 }}
                >
                  <View style={styles.bannerContent}>
                    <Text style={styles.bannerTitle}>{b.title}</Text>
                    {b.subtitle ? (
                      <Text style={styles.bannerSubtitle}>{b.subtitle}</Text>
                    ) : null}
                    <View style={styles.bannerBtn}>
                      <Text style={styles.bannerBtnText}>{t.bookNow}</Text>
                      <Icon name="arrow-right" size={12} color={theme.colors.onBrand} />
                    </View>
                  </View>
                  <View style={styles.bannerMedia}>
                    <PrivateImage
                      objectPath={b.imageUrl}
                      style={styles.bannerImage}
                      fallback={<Icon name={(b.iconName || "star") as any} size={38} color={theme.colors.onBrand} />}
                    />
                  </View>
                </LinearGradient>
              </Pressable>
            ))}
          </ScrollView>
        </View>
        ) : null}

        {/* Active Broadcast Live Banner */}
        {activeBroadcasts.length > 0 && (
          <AnimatedCard delay={110}>
            <Pressable
              style={styles.activeBroadcastCard}
              onPress={() =>
                router.push({
                  pathname: "/(customer)/broadcast-status",
                  params: { requestId: activeBroadcasts[0].id },
                } as any)
              }
            >
              <LinearGradient
                colors={[theme.colors.success, theme.colors.primaryPressed]}
                style={styles.activeBroadcastGrad}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 0 }}
              >
                {/* Pulsing live dot */}
                <View style={styles.liveDotWrap}>
                  <Animated.View style={[styles.liveDotOuter, { opacity: pulseAnim }]} />
                  <View style={styles.liveDotInner} />
                </View>

                <View style={{ flex: 1 }}>
                  <Text style={styles.activeBroadcastLabel}>LIVE BROADCAST</Text>
                  <Text style={styles.activeBroadcastService} numberOfLines={1}>
                    {activeBroadcasts[0].serviceLabel || tr("Broadcast Request")}
                  </Text>
                  <Text style={styles.activeBroadcastSub}>
                    {activeBroadcasts[0].responses?.filter((r: any) => r.status === "pending").length > 0
                      ? `${activeBroadcasts[0].responses.filter((r: any) => r.status === "pending").length} provider${activeBroadcasts[0].responses.filter((r: any) => r.status === "pending").length > 1 ? "s" : ""} responded`
                      : tr("Waiting for providers to respond...")}
                    {activeBroadcasts.length > 1 ? ` · +${activeBroadcasts.length - 1} more` : ""}
                  </Text>
                </View>

                <View style={styles.activeBroadcastBtn}>
                  <Text style={styles.activeBroadcastBtnText}>View</Text>
                  <Icon name="arrow-right" size={13} color={theme.colors.onBrand} />
                </View>
              </LinearGradient>
            </Pressable>
          </AnimatedCard>
        )}

        {/* InDrive-style Broadcast Banner */}
        {homeConfig.showBroadcastCta ? (
        <View>
          <Pressable
            style={styles.broadcastCTA}
            onPress={() => router.push("/(customer)/book-service" as any)}
          >
            <LinearGradient
              colors={[theme.colors.secondary, theme.colors.secondaryPressed]}
              style={styles.broadcastGrad}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
            >
              <View style={{ flex: 1 }}>
                <Text style={styles.broadcastCTATitle}>Broadcast a Job</Text>
                <Text style={styles.broadcastCTASub}>
                  Describe your problem → set your price → providers respond
                </Text>
              </View>
              <View style={styles.broadcastCTAArrow}>
                <Icon name="send" size={24} color="rgba(255,255,255,0.8)" />
              </View>
            </LinearGradient>
          </Pressable>
        </View>
        ) : null}

        <View>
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
                {displayCategories.map((s) => (
                  <ServiceCard
                    key={s.id}
                    service={s}
                    onPress={() =>
                      router.push({
                        pathname: "/(customer)/service-providers",
                        params: { serviceId: s.slug || s.id },
                      })
                    }
                  />
                ))}
            </ScrollView>
          </View>
        </View>

        {homeConfig.showPlatformStats && platformStats ? (
        <View>
          <View style={styles.section}>
            <View style={styles.statsRow}>
              <View style={[styles.statCard, { backgroundColor: theme.colors.surfaceAlt }]}>
                <Text style={[styles.statValue, { color: theme.colors.primary }]}>
                  {platformStats.providerCount}+
                </Text>
                <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.82} style={[styles.statLabel, { color: theme.colors.textSecondary }, isUrdu && styles.urduText]}>
                  {t.workers}
                </Text>
              </View>
              <View style={[styles.statCard, { backgroundColor: theme.colors.premiumSoft }]}>
                <Text style={[styles.statValue, { color: theme.colors.secondary }]}>
                  {platformStats.categoryCount}
                </Text>
                <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.82} style={[styles.statLabel, { color: theme.colors.textSecondary }, isUrdu && styles.urduText]}>
                  {t.services}
                </Text>
              </View>
              <View style={[styles.statCard, { backgroundColor: theme.colors.successSoft }]}>
                <Text style={[styles.statValue, { color: theme.colors.success }]}>
                  {platformStats.avgRating}★
                </Text>
                <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.82} style={[styles.statLabel, { color: theme.colors.textSecondary }, isUrdu && styles.urduText]}>
                  {t.avgRating}
                </Text>
              </View>
            </View>
          </View>
        </View>
        ) : null}

        {homeConfig.showTopProviders && displayProviders.length > 0 ? (
        <View>
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: theme.colors.text }, isUrdu && styles.urduText]}>
                {t.topRatedNearby}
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
        </View>
        ) : null}

        <View>
          <Pressable
            style={styles.negotiateCard}
            onPress={() =>
              router.push({
                pathname: "/(customer)/service-providers",
                params: { serviceId: "all" },
              })
            }
          >
            <LinearGradient
              colors={[theme.colors.secondary, theme.colors.secondaryPressed]}
              style={styles.negotiateGrad}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
            >
              <View style={styles.negotiateLeft}>
                <Text style={[styles.negotiateTitle, isUrdu && styles.urduText]}>
                  {t.negotiatePrice}
                </Text>
                <Text
                  style={[styles.negotiateSubtitle, isUrdu && styles.urduText]}
                >
                  {t.indriveStyle}
                </Text>
                <View style={styles.negotiateBtn}>
                  <Text
                    style={[styles.negotiateBtnText, isUrdu && styles.urduText]}
                  >
                    {t.makeAnOffer}
                  </Text>
                  <Icon name="arrow-right" size={13} color={theme.colors.onBrand} />
                </View>
              </View>
              <Icon
                name="trending-down"
                size={52}
                color="rgba(255,255,255,0.25)"
              />
            </LinearGradient>
          </Pressable>
        </View>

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
  headerIdentity: { flex: 1, minWidth: 0 },
  greeting: { ...theme.typography.h2, color: theme.colors.text, letterSpacing: -0.35 },
  locationRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginTop: 3,
  },
  location: { ...theme.typography.caption, color: theme.colors.textSecondary, fontFamily: theme.typography.label.fontFamily },
  notifBtn: {
    width: redesign.control.iconButtonSize,
    height: redesign.control.iconButtonSize,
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
  searchIconBg: {
    width: 30,
    height: 30,
    borderRadius: 9,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  searchPlaceholder: { flex: 1, ...theme.typography.body, color: theme.colors.textMuted },
  filterBtn: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: { flex: 1 },
  scrollContent: { paddingBottom: 100 },
  bannerScroll: { paddingHorizontal: redesign.layout.horizontalPadding, paddingTop: 16 },
  banner: {
    width: 286,
    minHeight: 138,
    borderRadius: theme.radius.xl,
    marginRight: 12,
    padding: 18,
    flexDirection: "row",
    gap: 12,
    overflow: "hidden",
  },
  bannerContent: { flex: 1, justifyContent: "space-between" },
  bannerTitle: { ...theme.typography.h2, color: theme.colors.onBrand, letterSpacing: -0.3 },
  bannerSubtitle: {
    fontSize: 12,
    color: "rgba(255,255,255,0.8)",
    lineHeight: 17,
  },
  bannerBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    alignSelf: "flex-start",
    backgroundColor: "rgba(255,255,255,0.25)",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 20,
  },
  bannerBtnText: { color: theme.colors.onBrand, fontSize: 12, fontWeight: "700" },
  bannerMedia: { width: 60, height: 60, borderRadius: theme.radius.md, overflow: "hidden", alignItems: "center", justifyContent: "center", alignSelf: "center", backgroundColor: "rgba(255,255,255,0.12)" },
  bannerImage: { width: 60, height: 60 },
  section: { paddingHorizontal: redesign.layout.horizontalPadding, paddingTop: redesign.layout.sectionGap, gap: 12 },
  sectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  sectionTitle: { ...theme.typography.h3, color: theme.colors.text },
  seeAll: { ...theme.typography.label, color: theme.colors.primary },
  servicesRow: { flexDirection: "row", gap: 8, paddingEnd: 16, paddingVertical: 4 },
  statsRow: { flexDirection: "row", gap: 8 },
  statCard: {
    flex: 1,
    borderRadius: theme.radius.md,
    padding: 14,
    alignItems: "center",
    gap: 4,
    borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.border,
  },
  statValue: { ...theme.typography.h3 },
  statLabel: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, color: theme.colors.textSecondary },
  providerList: { gap: 8 },
  negotiateCard: {
    marginHorizontal: redesign.layout.horizontalPadding,
    marginTop: redesign.layout.sectionGap,
    borderRadius: theme.radius.xl,
    overflow: "hidden",
    ...theme.shadows.sm,
  },
  negotiateGrad: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    padding: 16,
  },
  negotiateLeft: { flex: 1, gap: 6 },
  negotiateTitle: { fontSize: 17, fontWeight: "800", color: theme.colors.onBrand },
  negotiateSubtitle: {
    fontSize: 12,
    color: "rgba(255,255,255,0.8)",
    lineHeight: 17,
  },
  negotiateBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    alignSelf: "flex-start",
    backgroundColor: "rgba(255,255,255,0.25)",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 20,
    marginTop: 4,
  },
  negotiateBtnText: { color: theme.colors.onBrand, fontSize: 12, fontWeight: "700" },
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
  homeRetryText: { color: theme.colors.primary, fontSize: 12, fontWeight: "800" },
  urduText: {
    fontFamily: "System",
    writingDirection: "rtl",
    textAlign: "right",
  },

  activeBroadcastCard: {
    marginHorizontal: redesign.layout.horizontalPadding,
    marginTop: 10,
    borderRadius: theme.radius.xl,
    overflow: "hidden",
    ...theme.shadows.sm,
  },
  activeBroadcastGrad: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 14,
    paddingHorizontal: 16,
    gap: 12,
  },
  liveDotWrap: {
    width: 20,
    height: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  liveDotOuter: {
    position: "absolute",
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: theme.colors.successSoft,
  },
  liveDotInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: theme.colors.surface,
  },
  activeBroadcastLabel: {
    fontSize: 9,
    fontWeight: "800",
    color: "rgba(255,255,255,0.7)",
    letterSpacing: 1.2,
    marginBottom: 2,
  },
  activeBroadcastService: {
    fontSize: 15,
    fontWeight: "800",
    color: theme.colors.onBrand,
  },
  activeBroadcastSub: {
    fontSize: 11,
    color: "rgba(255,255,255,0.8)",
    marginTop: 2,
  },
  activeBroadcastBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "rgba(255,255,255,0.2)",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 20,
  },
  activeBroadcastBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.colors.onBrand,
  },

  broadcastCTA: {
    marginHorizontal: redesign.layout.horizontalPadding,
    marginTop: 10,
    borderRadius: theme.radius.xl,
    overflow: "hidden",
    ...theme.shadows.sm,
  },
  broadcastGrad: {
    flexDirection: "row",
    alignItems: "center",
    padding: 18,
    gap: 12,
  },
  broadcastCTATitle: { fontSize: 16, fontWeight: "700", color: theme.colors.onBrand },
  broadcastCTASub: {
    fontSize: 12,
    color: "rgba(255,255,255,0.85)",
    lineHeight: 17,
    marginTop: 4,
  },
  broadcastCTAArrow: {
    width: 42,
    height: 42,
    borderRadius: 14,
    backgroundColor: "rgba(255,255,255,0.2)",
    alignItems: "center",
    justifyContent: "center",
  },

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
