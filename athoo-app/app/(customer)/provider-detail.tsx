import { normalizeProviderRating } from "@/utils/discovery";
import { Icon } from "@/components/ui/Icon";
import { LinearGradient } from "expo-linear-gradient";
import { router, useLocalSearchParams } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { PrivateImage } from "@/services/storage";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/context/ThemeContext";
import type { AthooTheme } from "@/design/theme";
import { redesign } from "@/design/redesign";
import { getCategoryAppearance } from "@/utils/categoryAppearance";
import { AnimatedCard } from "@/components/ui/AnimatedCard";
import { useAuth } from "@/context/AuthContext";
import { useChat } from "@/context/ChatContext";
import { useNegotiation } from "@/context/NegotiationContext";
import { Provider } from "@/data/services";
import { useCategories } from "@/context/CategoriesContext";
import { api, realtime } from "@/services/api";
import { ScreenListSkeleton } from "@/components/design";
import { apiErrorToMessage } from "@/lib/apiError";
import { useToast } from "@/context/ToastContext";

interface Review {
  id: string;
  rating: number | null;
  review: string | null;
  customerName: string;
  service: string;
  createdAt: string;
}

function getInitials(name: string) {
  return name.split(" ").slice(0, 2).map((w) => w[0] || "").join("").toUpperCase();
}

function timeAgo(ts: string) {
  const diff = Math.floor((Date.now() - new Date(ts).getTime()) / 1000);
  if (diff < 86400) return "Today";
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  const d = new Date(ts);
  return d.toLocaleDateString("en-PK", { day: "numeric", month: "short", year: "numeric" });
}

export default function ProviderDetailScreen() {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { providerId, serviceId } = useLocalSearchParams<{ providerId: string; serviceId?: string }>();
  const { user, toggleSaved } = useAuth();
  const { getOrCreateChat } = useChat();
  const { getMyNegotiations } = useNegotiation();
  const { getCategoryBySlug } = useCategories();
  const { showError } = useToast();
  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === "web" ? 67 : insets.top;
  const [activeTab, setActiveTab] = useState<"about" | "reviews">("about");
  const [provider, setProvider] = useState<Provider | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const providerRequest = useRef(0);
  const reviewsRequest = useRef(0);
  const chatInFlight = useRef(false);
  const [chatLoading, setChatLoading] = useState(false);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [reviewsError, setReviewsError] = useState<string | null>(null);
  const [isSaved, setIsSaved] = useState(false);
  const [selectedServiceId, setSelectedServiceId] = useState(serviceId || "");

  const loadProvider = useCallback(async (showLoader = false) => {
    const request = ++providerRequest.current;
    if (showLoader) { setProvider(null); setLoading(true); }
    setLoadError(null);
    try {
      const response = await api.getProvider(providerId);
      if (providerRequest.current === request) setProvider(response.provider as Provider);
    } catch (error) {
      if (providerRequest.current !== request) return;
      setProvider(null);
      if ((error as { status?: number })?.status !== 404) {
        setLoadError(apiErrorToMessage(error, "We couldn't load this provider. Please try again."));
      }
    } finally {
      if (providerRequest.current === request) setLoading(false);
    }
  }, [providerId]);

  useEffect(() => {
    void loadProvider(true);
    return () => { providerRequest.current++; };
  }, [loadProvider]);

  useEffect(() => {
    return realtime.on((message) => {
      const payload = (message.payload || {}) as Record<string, unknown>;
      if (
        message.type === "admin:event" &&
        payload.resource === "providers" &&
        payload.providerId === providerId
      ) {
        void loadProvider(false);
      }
    });
  }, [loadProvider, providerId]);

  const serviceOptions = useMemo(() => (provider?.services || []).map((slug) => {
    const category = getCategoryBySlug(slug);
    return { slug, category, label: category?.name || slug };
  }), [getCategoryBySlug, provider?.services]);

  useEffect(() => {
    if (serviceOptions.length === 0) {
      setSelectedServiceId("");
      return;
    }
    setSelectedServiceId((current) => {
      if (current && serviceOptions.some((option) => option.slug === current)) return current;
      if (serviceId && serviceOptions.some((option) => option.slug === serviceId)) return serviceId;
      return serviceOptions[0].slug;
    });
  }, [serviceId, serviceOptions]);

  const selectedService = serviceOptions.find((option) => option.slug === selectedServiceId) || serviceOptions[0];
  const serviceLabel = selectedService?.label || "General Service";
  const existingNegotiation = useMemo(() => {
    if (!user || !provider) return null;
    const acceptedServiceKeys = new Set([selectedService?.slug, serviceLabel].filter(Boolean).map((value) => String(value).toLowerCase()));
    return getMyNegotiations(user.id).find((negotiation) =>
      negotiation.providerId === provider.id &&
      acceptedServiceKeys.has(String(negotiation.service || "").toLowerCase()) &&
      ["customer_offer", "provider_counter"].includes(negotiation.status)
    ) || null;
  }, [getMyNegotiations, provider, selectedService?.slug, serviceLabel, user]);

  useEffect(() => {
    setIsSaved(!!user?.savedProviders?.includes(providerId));
  }, [providerId, user?.savedProviders]);

  const loadReviews = useCallback(async () => {
    const request = ++reviewsRequest.current;
    setReviewsLoading(true);
    setReviewsError(null);
    setReviews([]);
    try {
      const res = await api.getProviderReviews(providerId);
      if (reviewsRequest.current === request) setReviews(res.reviews);
    } catch (error) {
      if (reviewsRequest.current === request) setReviewsError(apiErrorToMessage(error, "We couldn't load reviews. Please try again."));
    } finally {
      if (reviewsRequest.current === request) setReviewsLoading(false);
    }
  }, [providerId]);

  useEffect(() => {
    if (activeTab !== "reviews") return;
    void loadReviews();
    return () => { reviewsRequest.current++; };
  }, [activeTab, loadReviews]);

  const handleToggleSaved = async () => {
    if (!user) {
      Alert.alert("Login Required", "Please login to save providers.");
      return;
    }

    await toggleSaved(providerId);
  };

  const handleChat = async () => {
    if (!user) {
      Alert.alert("Login Required", "Please login to chat.");
      return;
    }
    if (!provider || chatInFlight.current) return;
    chatInFlight.current = true;
    setChatLoading(true);
    try {
      const chat = await getOrCreateChat(user.id, user.name, provider.id, provider.name, undefined, serviceLabel);
      router.push({
        pathname: "/(customer)/chat-room",
        params: { chatId: chat.id, otherUserId: provider.id, otherUserName: provider.name, otherUserImage: provider.profileImage || undefined, otherUserColor: provider.profileColor || undefined },
      });
    } catch (error) {
      showError("Unable to open chat", apiErrorToMessage(error, "Please try opening the chat again."));
    } finally {
      chatInFlight.current = false;
      setChatLoading(false);
    }
  };

  if (loading) {
    return (
      <View style={[styles.container, { paddingTop: topPad }]}>
        <View style={{ padding: 20, gap: 16 }}>
          <Pressable onPress={() => router.back()} accessibilityRole="button" accessibilityLabel="Back" style={{ alignSelf: "flex-start", padding: 6 }}>
            <Icon name="arrow-left" size={22} color={theme.colors.text} />
          </Pressable>
          <ScreenListSkeleton label="Loading provider profile…" />
        </View>
      </View>
    );
  }

  if (!provider) {
    return (
      <View style={[styles.container, { paddingTop: topPad }]}>
        <View style={styles.notFound}>
          <Icon name="alert-circle" size={36} color={theme.colors.danger} />
          <Text style={styles.notFoundText}>{loadError ? "Unable to load provider" : "Provider not found"}</Text>
          {loadError && <>
            <Text style={{ color: theme.colors.textSecondary, textAlign: "center", paddingHorizontal: 24 }}>{loadError}</Text>
            <Pressable onPress={() => void loadProvider(true)} accessibilityRole="button" accessibilityLabel="Retry provider profile">
              <Text style={styles.backLink}>Try again</Text>
            </Pressable>
          </>}
          <Pressable onPress={() => router.back()} accessibilityRole="button" accessibilityLabel="Go back">
            <Text style={styles.backLink}>Go back</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const initials = getInitials(provider.name);
  const color = provider.profileColor || theme.colors.primary;
  const ratingNum = normalizeProviderRating(provider.rating);
  const ratingDisplay = ratingNum > 0 ? ratingNum.toFixed(1) : "New";
  const rateLabel = provider.ratePerHour ? `Rs. ${provider.ratePerHour.toLocaleString()}/hr` : "Negotiable";

  return (
    <View style={[styles.container, { paddingTop: topPad }]}>
      <ScrollView style={styles.scroll} showsVerticalScrollIndicator={false}>
        <LinearGradient colors={[theme.colors.primary, theme.colors.primaryPressed]} style={styles.headerGrad}>
          <Pressable style={styles.backBtn} onPress={() => router.back()}>
            <Icon name="arrow-left" size={20} color={theme.colors.onBrand} />
          </Pressable>
          <Pressable style={styles.heartBtn} onPress={handleToggleSaved}>
            <Icon name={isSaved ? "heart" : "heart-outline"} size={18} color={isSaved ? theme.colors.danger : "rgba(255,255,255,0.85)"} />
            <Text style={[styles.heartBtnLabel, isSaved && { color: theme.colors.danger }]}>
              {isSaved ? "Saved" : "Save"}
            </Text>
          </Pressable>
          <View style={styles.providerHero}>
            <PrivateImage
              objectPath={provider.profileImage}
              style={[styles.avatarLarge, { borderColor: "rgba(255,255,255,0.6)" }]}
              fallback={(
                <View style={[styles.avatarLarge, { backgroundColor: color + "30", borderColor: "rgba(255,255,255,0.6)" }]}>
                  <Text style={styles.avatarText}>{initials}</Text>
                </View>
              )}
            />
            {provider.isAvailable && <View style={styles.availableDot} />}
          </View>
          <Text style={styles.providerName}>{provider.name}</Text>
          <View style={styles.badgesRow}>
            {serviceOptions.map((option) => (
              <Pressable
                key={option.slug}
                onPress={() => setSelectedServiceId(option.slug)}
                style={[styles.serviceTag, selectedService?.slug === option.slug && styles.serviceTagSelected]}
                accessibilityRole="button"
                accessibilityState={{ selected: selectedService?.slug === option.slug }}
                accessibilityLabel={`Select ${option.label}`}
              >
                <Icon name={(option.category?.icon || "tool") as any} size={13} color={theme.colors.onBrand} />
                <Text style={styles.serviceTagText}>{option.label}</Text>
              </Pressable>
            ))}
            {provider.isVerified && (
              <View style={styles.serviceTag}>
                <Icon name="check-circle" size={13} color={theme.colors.onBrand} />
                <Text style={styles.serviceTagText}>Verified Pro</Text>
              </View>
            )}
            <View style={styles.serviceTag}>
              <Icon name="map-pin" size={13} color={theme.colors.onBrand} />
              <Text style={styles.serviceTagText}>{provider.location ? provider.location : "Pakistan"}</Text>
            </View>
          </View>
        </LinearGradient>

        <AnimatedCard delay={60}>
          <View style={styles.statsCard}>
            <View style={styles.statItem}>
              <Text style={styles.statVal}>{ratingDisplay}</Text>
              <View style={styles.starsRow}>
                {[1, 2, 3, 4, 5].map((i) => (
                  <Icon key={i} name="star" size={9} color={i <= Math.round(ratingNum) ? theme.colors.accent : theme.colors.border} />
                ))}
              </View>
              <Text style={styles.statLbl}>Rating</Text>
            </View>
            <View style={styles.statDiv} />
            <View style={styles.statItem}>
              <Text style={styles.statVal}>{provider.totalJobs || 0}</Text>
              <Text style={styles.statLbl}>Jobs Done</Text>
            </View>
            <View style={styles.statDiv} />
            <View style={styles.statItem}>
              <Text style={styles.statVal}>{provider.experience || "–"}</Text>
              <Text style={styles.statLbl}>Experience</Text>
            </View>
            <View style={styles.statDiv} />
            <View style={styles.statItem}>
              <Text style={[styles.statVal, { color: theme.colors.secondary, fontSize: 14 }]}>
                {provider.ratePerHour ? `Rs.${provider.ratePerHour}/h` : "Open"}
              </Text>
              <Text style={styles.statLbl}>Hourly Rate</Text>
            </View>
          </View>
        </AnimatedCard>

        {serviceOptions.length > 1 && (
          <AnimatedCard delay={90}>
            <View style={styles.serviceSelectorCard}>
              <View style={styles.serviceSelectorHeader}>
                <View style={styles.serviceSelectorIcon}>
                  <Icon name="briefcase" size={16} color={theme.colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.serviceSelectorTitle}>Choose the required service</Text>
                  <Text style={styles.serviceSelectorText}>Chat, negotiation, and booking will use this service.</Text>
                </View>
              </View>
              <View style={styles.serviceSelectorChips}>
                {serviceOptions.map((option) => {
                  const selected = selectedService?.slug === option.slug;
                  const appearance = option.category ? getCategoryAppearance(option.category, theme) : null;
                  return (
                    <Pressable
                      key={option.slug}
                      onPress={() => setSelectedServiceId(option.slug)}
                      style={[
                        styles.serviceSelectorChip,
                        selected && styles.serviceSelectorChipSelected,
                        selected && appearance ? { borderColor: appearance.accent, backgroundColor: appearance.selectedBackground } : null,
                      ]}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                    >
                      <Icon name={(option.category?.icon || "tool") as any} size={13} color={selected && appearance ? appearance.accent : theme.colors.textSecondary} />
                      <Text style={[styles.serviceSelectorChipText, selected && { color: appearance?.accent || theme.colors.primary }]}>{option.label}</Text>
                      {selected && <Icon name="check-circle" size={13} color={appearance?.accent || theme.colors.primary} />}
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </AnimatedCard>
        )}

        <View style={styles.tabs}>
          {["about", "reviews"].map((tab) => (
            <Pressable
              key={tab}
              style={[styles.tab, activeTab === tab && styles.tabActive]}
              onPress={() => setActiveTab(tab as any)}
            >
              <Text style={[styles.tabText, activeTab === tab && styles.tabTextActive]}>
                {tab === "about" ? "About" : `Reviews (${provider.ratingCount || 0})`}
              </Text>
            </Pressable>
          ))}
        </View>

        {activeTab === "about" ? (
          <View style={styles.section}>
            {provider.bio ? (
              <AnimatedCard delay={80}>
                <Text style={styles.bio}>{provider.bio}</Text>
              </AnimatedCard>
            ) : null}

            <AnimatedCard delay={130}>
              <View style={styles.infoCard}>
                {provider.location ? (
                  <View style={styles.infoRow}>
                    <View style={styles.infoIconBg}>
                      <Icon name="map-pin" size={15} color={theme.colors.primary} />
                    </View>
                    <Text style={styles.infoLabel}>Location</Text>
                    <Text style={styles.infoVal}>{provider.location}</Text>
                  </View>
                ) : null}
                <View style={[styles.infoRow, provider.location ? { borderTopWidth: 1, borderTopColor: theme.colors.border } : {}]}>
                  <View style={styles.infoIconBg}>
                    <Icon name="dollar-sign" size={15} color={theme.colors.primary} />
                  </View>
                  <Text style={styles.infoLabel}>General Rate</Text>
                  <Text style={[styles.infoVal, { color: theme.colors.secondary, fontWeight: "700" }]}>
                    {rateLabel}
                  </Text>
                </View>
                <View style={[styles.infoRow, { borderTopWidth: 1, borderTopColor: theme.colors.border }]}>
                  <View style={styles.infoIconBg}>
                    <Icon name="message-circle" size={15} color={theme.colors.primary} />
                  </View>
                  <Text style={styles.infoLabel}>Contact</Text>
                  <Text style={styles.infoVal}>Via in-app chat only</Text>
                </View>
              </View>
            </AnimatedCard>

            <AnimatedCard delay={180}>
              <View style={styles.privacyCard}>
                <Icon name="shield" size={16} color={theme.colors.success} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.privacyTitle}>Your number is private</Text>
                  <Text style={styles.privacyText}>
                    Phone numbers are never shared. Chat through the app to protect your privacy.
                  </Text>
                </View>
              </View>
            </AnimatedCard>

            {provider.services && provider.services.length > 0 && (
              <AnimatedCard delay={230}>
                <Text style={styles.skillsTitle}>Services Offered</Text>
                <View style={styles.skillsRow}>
                  {serviceOptions.map((option) => {
                    const appearance = option.category ? getCategoryAppearance(option.category, theme) : null;
                    const selected = selectedService?.slug === option.slug;
                    return (
                      <Pressable
                        key={option.slug}
                        onPress={() => setSelectedServiceId(option.slug)}
                        style={[
                          styles.skillChip,
                          appearance ? { backgroundColor: appearance.background, borderColor: appearance.accent } : null,
                          selected && styles.skillChipSelected,
                        ]}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                      >
                        {option.category && appearance && <Icon name={option.category.icon as any} size={11} color={appearance.accent} />}
                        <Text style={[styles.skillText, appearance ? { color: appearance.accent } : null]}>{option.label}</Text>
                        {selected && <Icon name="check-circle" size={12} color={appearance?.accent || theme.colors.primary} />}
                      </Pressable>
                    );
                  })}
                </View>
              </AnimatedCard>
            )}
          </View>
        ) : (
          <View style={styles.section}>
            {reviewsLoading ? (
              <ScreenListSkeleton label="Loading provider reviews…" count={2} />
            ) : reviewsError ? (
              <View style={styles.emptyReviews}>
                <Text style={styles.emptyReviewsTitle}>Unable to load reviews</Text>
                <Text style={styles.emptyReviewsText}>{reviewsError}</Text>
                <Pressable onPress={() => void loadReviews()} accessibilityRole="button" accessibilityLabel="Retry provider reviews">
                  <Text style={styles.backLink}>Try again</Text>
                </Pressable>
              </View>
            ) : reviews.length === 0 ? (
              <View style={styles.emptyReviews}>
                <Icon name="star" size={40} color={theme.colors.border} />
                <Text style={styles.emptyReviewsTitle}>No Reviews Yet</Text>
                <Text style={styles.emptyReviewsText}>Reviews appear here after customers complete bookings</Text>
              </View>
            ) : (
              reviews.map((r, i) => (
                <AnimatedCard key={r.id} delay={80 + i * 60}>
                  <View style={styles.reviewCard}>
                    <View style={styles.reviewHeader}>
                      <View style={styles.reviewAvatar}>
                        <Text style={styles.reviewAvatarText}>{(r.customerName || "?")[0].toUpperCase()}</Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <View style={styles.reviewNameRow}>
                          <Text style={styles.reviewName}>{r.customerName}</Text>
                          <Icon name="check-circle" size={12} color={theme.colors.primary} />
                        </View>
                        <View style={styles.reviewStars}>
                          {[1, 2, 3, 4, 5].map((j) => (
                            <Icon key={j} name="star" size={11} color={j <= (r.rating || 0) ? theme.colors.accent : theme.colors.border} />
                          ))}
                        </View>
                      </View>
                      <Text style={styles.reviewDate}>{timeAgo(r.createdAt)}</Text>
                    </View>
                    {r.review ? <Text style={styles.reviewText}>{r.review}</Text> : null}
                    <Text style={styles.reviewService}>{r.service}</Text>
                  </View>
                </AnimatedCard>
              ))
            )}
          </View>
        )}
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: (Platform.OS === "web" ? 34 : insets.bottom) + 12 }]}>
        <View style={styles.footerPriceRow}>
          <View>
            <Text style={styles.footerPriceLabel}>General hourly rate</Text>
            <Text style={styles.footerPrice}>{rateLabel}</Text>
            <Text style={styles.footerService}>Selected: {serviceLabel}</Text>
          </View>
          <View style={[styles.availBadge, !provider.isAvailable && styles.busyBadge]}>
            <View style={[styles.availDot, !provider.isAvailable && styles.busyDot]} />
            <Text style={[styles.availText, !provider.isAvailable && styles.busyText]}>
              {provider.isAvailable ? "Available Now" : "Busy"}
            </Text>
          </View>
        </View>
        <View style={styles.footerBtns}>
          <Pressable style={styles.chatBtn} onPress={handleChat} disabled={chatLoading} accessibilityRole="button" accessibilityLabel="Open chat" accessibilityState={{ busy: chatLoading, disabled: chatLoading }}>
            {chatLoading ? <ActivityIndicator size="small" color={theme.colors.primary} /> : <Icon name="message-circle" size={20} color={theme.colors.primary} />}
          </Pressable>
          <Pressable
            style={styles.negotiateBtn}
            onPress={() =>
              existingNegotiation
                ? router.push({ pathname: "/(customer)/negotiate", params: { negId: existingNegotiation.id } })
                : router.push({
                    pathname: "/(customer)/negotiate",
                    params: { providerId: provider.id, service: serviceLabel, serviceId: selectedService?.slug, providerRate: provider.ratePerHour ? String(provider.ratePerHour) : undefined },
                  })
            }
          >
            <Icon name="trending-down" size={16} color={theme.colors.secondary} />
            <Text style={styles.negotiateBtnText}>Negotiate</Text>
          </Pressable>
          <Pressable
            style={styles.bookBtn}
            onPress={() =>
              router.push({
                pathname: "/(customer)/book-service",
                params: {
                  providerId: provider.id,
                  providerName: provider.name,
                  providerRate: provider.ratePerHour ? String(provider.ratePerHour) : undefined,
                  serviceId: selectedService?.slug || undefined,
                },
              })
            }
          >
            <LinearGradient
              colors={[theme.colors.primary, theme.colors.primaryPressed]}
              style={styles.bookBtnGrad}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 0 }}
            >
              <Text style={styles.bookBtnText}>Book Now</Text>
            </LinearGradient>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const createStyles = (theme: AthooTheme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  notFound: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12 },
  notFoundText: { ...theme.typography.h3, color: theme.colors.text },
  backLink: { ...theme.typography.label, color: theme.colors.primary },
  scroll: { flex: 1 },
  headerGrad: { paddingTop: 16, paddingBottom: 36, alignItems: "center", gap: 8, paddingHorizontal: redesign.layout.horizontalPadding },
  backBtn: {
    position: "absolute", top: 16, left: redesign.layout.horizontalPadding,
    width: redesign.control.iconButtonSize, height: redesign.control.iconButtonSize, borderRadius: theme.radius.md,
    backgroundColor: "rgba(255,255,255,0.18)", alignItems: "center", justifyContent: "center",
    borderWidth: redesign.visual.cardBorderWidth, borderColor: "rgba(255,255,255,0.22)",
  },
  heartBtn: {
    position: "absolute", top: 16, right: redesign.layout.horizontalPadding,
    flexDirection: "column", alignItems: "center", justifyContent: "center",
    paddingHorizontal: 10, minHeight: redesign.control.iconButtonSize, borderRadius: theme.radius.md,
    backgroundColor: "rgba(255,255,255,0.18)", gap: 2,
    borderWidth: redesign.visual.cardBorderWidth, borderColor: "rgba(255,255,255,0.22)",
  },
  heartBtnLabel: {
    ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, color: "rgba(255,255,255,0.85)",
  },
  providerHero: { position: "relative", marginTop: 20 },
  avatarLarge: {
    width: 92, height: 92, borderRadius: 46,
    alignItems: "center", justifyContent: "center",
    borderWidth: 3,
  },
  avatarText: { fontSize: 30, fontWeight: "800", color: theme.colors.onBrand },
  availableDot: {
    position: "absolute", bottom: 4, right: 4,
    width: 22, height: 22, borderRadius: 11,
    backgroundColor: theme.colors.success, borderWidth: 3, borderColor: theme.colors.onBrand,
  },
  providerName: { ...theme.typography.h2, color: theme.colors.onBrand, marginTop: 4, letterSpacing: -0.25 },
  badgesRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "center" },
  serviceTag: {
    flexDirection: "row", alignItems: "center", gap: 5,
    paddingHorizontal: 10, minHeight: 30, justifyContent: "center", borderRadius: theme.radius.pill,
    backgroundColor: "rgba(255,255,255,0.2)",
  },
  serviceTagText: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, color: theme.colors.onBrand },
  serviceTagSelected: { borderWidth: 1.5, borderColor: "rgba(255,255,255,0.9)", backgroundColor: "rgba(255,255,255,0.32)" },
  statsCard: {
    flexDirection: "row", backgroundColor: theme.colors.surface,
    marginTop: -20, marginHorizontal: redesign.layout.horizontalPadding, borderRadius: theme.radius.lg, padding: 16,
    borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border,
    ...theme.shadows.md,
  },
  statItem: { flex: 1, alignItems: "center", gap: 3 },
  statVal: { ...theme.typography.h3, color: theme.colors.text },
  starsRow: { flexDirection: "row", gap: 1 },
  statLbl: { ...theme.typography.caption, color: theme.colors.textSecondary, fontFamily: theme.typography.label.fontFamily },
  statDiv: { width: 1, backgroundColor: theme.colors.border, marginVertical: 4 },
  serviceSelectorCard: { marginHorizontal: redesign.layout.horizontalPadding, marginTop: 14, padding: 14, borderRadius: theme.radius.lg, backgroundColor: theme.colors.surface, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, gap: 12, ...theme.shadows.sm },
  serviceSelectorHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  serviceSelectorIcon: { width: 34, height: 34, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.infoSoft },
  serviceSelectorTitle: { ...theme.typography.label, color: theme.colors.text },
  serviceSelectorText: { marginTop: 2, ...theme.typography.caption, color: theme.colors.textSecondary },
  serviceSelectorChips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  serviceSelectorChip: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, minHeight: 34, borderRadius: theme.radius.pill, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceAlt },
  serviceSelectorChipSelected: { borderWidth: redesign.visual.focusedBorderWidth },
  serviceSelectorChipText: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, color: theme.colors.textSecondary },
  tabs: {
    flexDirection: "row", marginHorizontal: redesign.layout.horizontalPadding, marginTop: 20,
    backgroundColor: theme.colors.surfaceAlt, borderRadius: theme.radius.md, padding: 4,
  },
  tab: { flex: 1, minHeight: redesign.control.compactHeight, alignItems: "center", justifyContent: "center", borderRadius: theme.radius.md },
  tabActive: { backgroundColor: theme.colors.surface, ...theme.shadows.sm },
  tabText: { ...theme.typography.label, color: theme.colors.textSecondary },
  tabTextActive: { color: theme.colors.text },
  section: { padding: redesign.layout.horizontalPadding, gap: 16 },
  bio: { ...theme.typography.body, color: theme.colors.text },
  infoCard: { backgroundColor: theme.colors.surface, borderRadius: theme.radius.lg, overflow: "hidden", borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, ...theme.shadows.sm },
  infoRow: { flexDirection: "row", alignItems: "center", gap: 12, padding: 14 },
  infoIconBg: { width: 34, height: 34, borderRadius: theme.radius.md, backgroundColor: theme.colors.infoSoft, alignItems: "center", justifyContent: "center" },
  infoLabel: { ...theme.typography.caption, color: theme.colors.textSecondary, width: 80 },
  infoVal: { flex: 1, ...theme.typography.label, color: theme.colors.text },
  privacyCard: {
    flexDirection: "row", alignItems: "flex-start", gap: 12,
    backgroundColor: theme.colors.successSoft, borderRadius: theme.radius.md, padding: 14,
    borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.success + "25",
  },
  privacyTitle: { ...theme.typography.label, color: theme.colors.text },
  privacyText: { ...theme.typography.caption, color: theme.colors.textSecondary, marginTop: 2 },
  skillsTitle: { ...theme.typography.label, color: theme.colors.text, marginBottom: 8 },
  skillsRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  skillChip: {
    flexDirection: "row", alignItems: "center", gap: 5,
    paddingHorizontal: 10, minHeight: 30, justifyContent: "center", borderRadius: theme.radius.pill,
    backgroundColor: theme.colors.surfaceAlt,
  },
  skillText: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, color: theme.colors.text },
  skillChipSelected: { borderWidth: 2 },
  emptyReviews: { alignItems: "center", paddingVertical: 60, gap: 10 },
  emptyReviewsTitle: { ...theme.typography.h3, color: theme.colors.text },
  emptyReviewsText: { ...theme.typography.body, color: theme.colors.textSecondary, textAlign: "center" },
  reviewCard: {
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.lg, padding: 14,
    borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, gap: 10, ...theme.shadows.sm,
  },
  reviewHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  reviewAvatar: {
    width: 34, height: 34, borderRadius: 17,
    backgroundColor: theme.colors.primary + "20", alignItems: "center", justifyContent: "center",
  },
  reviewAvatarText: { fontSize: 13, fontWeight: "700", color: theme.colors.primary },
  reviewNameRow: { flexDirection: "row", alignItems: "center", gap: 5 },
  reviewName: { ...theme.typography.label, color: theme.colors.text },
  reviewStars: { flexDirection: "row", gap: 2, marginTop: 2 },
  reviewDate: { ...theme.typography.caption, color: theme.colors.textMuted },
  reviewText: { ...theme.typography.body, color: theme.colors.textSecondary },
  reviewService: { ...theme.typography.caption, color: theme.colors.textMuted },
  footer: {
    backgroundColor: theme.colors.surface, paddingHorizontal: redesign.layout.horizontalPadding, paddingTop: 14,
    borderTopWidth: redesign.visual.cardBorderWidth, borderTopColor: theme.colors.border,
    ...theme.shadows.md,
  },
  footerPriceRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 12 },
  footerPriceLabel: { ...theme.typography.caption, color: theme.colors.textSecondary },
  footerPrice: { ...theme.typography.h3, color: theme.colors.primary },
  footerService: { marginTop: 1, ...theme.typography.caption, color: theme.colors.textMuted, fontFamily: theme.typography.label.fontFamily },
  availBadge: {
    flexDirection: "row", alignItems: "center", gap: 5,
    backgroundColor: theme.colors.successSoft, paddingHorizontal: 12, minHeight: 30, justifyContent: "center", borderRadius: theme.radius.pill,
  },
  busyBadge: { backgroundColor: theme.colors.danger + "15" },
  availDot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: theme.colors.success },
  busyDot: { backgroundColor: theme.colors.danger },
  availText: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, color: theme.colors.success },
  busyText: { color: theme.colors.danger },
  footerBtns: { flexDirection: "row", gap: 10, alignItems: "center" },
  chatBtn: {
    width: redesign.control.standardHeight, height: redesign.control.standardHeight, borderRadius: theme.radius.md,
    backgroundColor: theme.colors.infoSoft, alignItems: "center", justifyContent: "center",
    borderWidth: redesign.visual.inputBorderWidth, borderColor: theme.colors.primary + "30",
  },
  negotiateBtn: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
    paddingHorizontal: 14, minHeight: redesign.control.standardHeight, borderRadius: theme.radius.md,
    backgroundColor: theme.colors.secondary + "15", borderWidth: redesign.visual.inputBorderWidth, borderColor: theme.colors.secondary + "30",
  },
  negotiateBtnText: { ...theme.typography.label, color: theme.colors.secondary },
  bookBtn: { flex: 1, borderRadius: theme.radius.md, overflow: "hidden", ...theme.shadows.sm },
  bookBtnGrad: { minHeight: redesign.control.standardHeight, alignItems: "center", justifyContent: "center", paddingHorizontal: 16 },
  bookBtnText: { ...theme.typography.label, color: theme.colors.onBrand },
});

