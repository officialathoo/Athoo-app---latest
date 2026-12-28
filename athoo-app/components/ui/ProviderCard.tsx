import { Icon } from "@/components/ui/Icon";
import React, { useMemo } from "react";
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { AppText } from "@/components/design";
import { PrivateImage } from "@/services/storage";
import { useLang } from "@/context/LanguageContext";
import { useCategories } from "@/context/CategoriesContext";
import { Provider } from "@/data/services";
import { useTheme } from "@/context/ThemeContext";
import { normalizeProviderRating } from "@/utils/discovery";
import type { AthooTheme } from "@/design/theme";

function getInitials(name: string): string {
  return name
    .split(" ")
    .slice(0, 2)
    .map((word) => word[0] || "")
    .join("")
    .toUpperCase();
}

function getProviderBadges(
  provider: Provider,
  rating: number,
): Array<{ label: string; icon: string }> {
  const badges: Array<{ label: string; icon: string }> = [];
  const jobs = provider.totalJobs || 0;

  if ((provider as any).isPremium) {
    badges.push({
      label: "Premium",
      icon: "crown",
    });
  }

  if (rating >= 4.7) {
    badges.push({
      label: "Top rated",
      icon: "star",
    });
  } else if (jobs >= 100) {
    badges.push({
      label: "Experienced",
      icon: "award",
    });
  }

  return badges.slice(0, 2);
}

interface ProviderCardProps {
  provider: Provider;
  onPress?: () => void;
  distanceText?: string;
  rightAction?: React.ReactNode;
  testID?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  presenceTestID?: string;
  loadImage?: boolean;
}

export function ProviderCard({
  provider,
  onPress,
  distanceText,
  rightAction,
  testID,
  accessibilityLabel,
  accessibilityHint,
  presenceTestID,
  loadImage = true,
}: ProviderCardProps) {
  const { t, isUrdu } = useLang();
  const { getCategoryBySlug } = useCategories();
  const { theme } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const compact = width < 360 || fontScale > 1.25;
  const styles = useMemo(() => createStyles(theme), [theme]);

  const initials = getInitials(provider.name);
  const serviceLabels = (provider.services || [])
    .map((service) => {
      const category = getCategoryBySlug(service);
      return category
        ? isUrdu
          ? category.nameUrdu || category.name
          : category.name
        : service;
    })
    .filter(Boolean);

  const visibleServices = serviceLabels.slice(0, 2);
  const remainingServiceCount = Math.max(0, serviceLabels.length - visibleServices.length);
  const serviceLabel = visibleServices.length
    ? `${visibleServices.join(" • ")}${remainingServiceCount ? ` • +${remainingServiceCount}` : ""}`
    : t.generalServices;

  const rating = normalizeProviderRating(provider.rating);
  const avatarColor = provider.profileColor || theme.colors.primary;
  const badges = getProviderBadges(provider, rating);
  const cardAccessibilityLabel = accessibilityLabel ?? (onPress ? `View ${provider.name}` : undefined);

  return (
    <Pressable
      onPress={onPress}
      testID={testID}
      accessibilityRole={onPress ? "button" : undefined}
      accessibilityLabel={cardAccessibilityLabel}
      accessibilityHint={accessibilityHint}
      style={({ pressed }) => [
        styles.card,
        compact && styles.compactCard,
        {
          backgroundColor: pressed ? theme.colors.surfaceAlt : theme.colors.surface,
          borderColor: theme.colors.border,
        },
        pressed && styles.pressed,
      ]}
    >
      <View style={styles.avatarContainer}>
        <PrivateImage
          objectPath={provider.profileImage}
          enabled={loadImage}
          thumbnailWidth={192}
          style={styles.avatar}
          fallback={
            <View
              style={[
                styles.avatar,
                {
                  backgroundColor: `${avatarColor}16`,
                  borderColor: `${avatarColor}38`,
                },
              ]}
            >
              <AppText variant="bodyStrong" style={{ color: avatarColor }}>
                {initials}
              </AppText>
            </View>
          }
        />
      </View>

      <View style={styles.content}>
        <View style={styles.titleRow}>
          <AppText variant="bodyStrong" numberOfLines={2} style={styles.name}>
            {provider.name}
          </AppText>
          {provider.isVerified ? (
            <Icon name="check-circle" size={15} color={theme.colors.primary} />
          ) : null}
        </View>

        <AppText
          variant="caption"
          tone="secondary"
          numberOfLines={1}
          style={isUrdu ? styles.urduText : undefined}
          accessibilityLabel={`Services: ${
            serviceLabels.length ? serviceLabels.join(", ") : t.generalServices
          }`}
        >
          {serviceLabel}
        </AppText>

        <View style={styles.metaRow}>
          <View style={styles.metaItem}>
            <Icon name="star" size={13} color={theme.colors.warning} />
            <AppText variant="caption" tone="secondary">
              {rating > 0 ? rating.toFixed(1) : t.newProvider}
            </AppText>
          </View>

          <View style={[styles.metaDot, { backgroundColor: theme.colors.textMuted }]} />

          <AppText variant="caption" tone="secondary">
            {provider.totalJobs || 0} {t.jobs}
          </AppText>

          {distanceText ? (
            <>
              <View style={[styles.metaDot, { backgroundColor: theme.colors.textMuted }]} />
              <View style={styles.metaItem}>
                <Icon name="map-pin" size={12} color={theme.colors.textMuted} />
                <AppText variant="caption" tone="muted" numberOfLines={1}>
                  {distanceText}
                </AppText>
              </View>
            </>
          ) : provider.location ? (
            <>
              <View style={[styles.metaDot, { backgroundColor: theme.colors.textMuted }]} />
              <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.location}>
                {provider.location}
              </AppText>
            </>
          ) : null}
        </View>

        {badges.length ? (
          <View style={styles.badgesRow}>
            {badges.map((badge) => (
              <View key={badge.label} style={styles.badge}>
                <Icon name={badge.icon} size={12} color={theme.colors.textSecondary} />
                <AppText variant="caption" style={styles.badgeText}>
                  {badge.label}
                </AppText>
              </View>
            ))}
          </View>
        ) : null}
      </View>

      <View style={[styles.trailing, compact && styles.compactTrailing]}>
        <View
          style={[
            styles.availability,
            provider.isAvailable && { backgroundColor: theme.colors.successSoft },
          ]}
          testID={presenceTestID}
          accessibilityLabel={provider.isAvailable ? t.available : t.busy}
        >
          <AppText
            variant="caption"
            style={{
              color: provider.isAvailable ? theme.colors.success : theme.colors.textSecondary,
              fontWeight: "600",
            }}
          >
            {provider.isAvailable ? t.available : t.busy}
          </AppText>
        </View>

        {provider.ratePerHour ? (
          <View style={styles.rateBlock}>
            <AppText variant="label" style={{ color: theme.colors.text }}>
              Rs. {provider.ratePerHour.toLocaleString()}
            </AppText>
            <AppText variant="caption" tone="muted">
              /hr
            </AppText>
          </View>
        ) : null}

        {rightAction}
      </View>
    </Pressable>
  );
}

const createStyles = (theme: AthooTheme) =>
  StyleSheet.create({
    card: {
      flexDirection: "row",
      alignItems: "flex-start",
      borderRadius: theme.radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      padding: theme.spacing.md,
      marginBottom: theme.spacing.sm,
      gap: theme.spacing.md,
    },
    compactCard: { flexWrap: "wrap" },
    compactTrailing: { flexBasis: "100%", maxWidth: "100%", flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" },
    pressed: {
      opacity: 0.96,
      transform: [{ scale: 0.995 }],
    },
    avatarContainer: {
      position: "relative",
    },
    avatar: {
      width: 50,
      height: 50,
      borderRadius: 25,
      alignItems: "center",
      justifyContent: "center",
      borderWidth: 1.5,
    },
    content: {
      flex: 1,
      minWidth: 0,
      gap: 4,
    },
    titleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
    },
    name: {
      flex: 1,
    },
    metaRow: {
      minHeight: 18,
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 5,
    },
    metaItem: {
      flexDirection: "row",
      alignItems: "center",
      gap: 3,
      maxWidth: 118,
    },
    metaDot: {
      width: 3,
      height: 3,
      borderRadius: 2,
    },
    location: {
      flexShrink: 1,
      maxWidth: 120,
    },
    badgesRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 5,
      marginTop: 2,
    },
    badge: {
      minHeight: 21,
      paddingHorizontal: 0,
      borderRadius: theme.radius.pill,
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
    },
    badgeText: {
      fontSize: 11,
      color: theme.colors.textSecondary,
      lineHeight: 15,
      fontWeight: "600",
    },
    trailing: {
      alignItems: "flex-end",
      gap: 7,
      maxWidth: 90,
    },
    availability: {
      minHeight: 24,
      backgroundColor: theme.colors.surfaceAlt,
      paddingHorizontal: 8,
      borderRadius: theme.radius.pill,
      alignItems: "center",
      justifyContent: "center",
    },
    rateBlock: {
      alignItems: "flex-end",
    },
    urduText: {
      writingDirection: "rtl",
      textAlign: "right",
    },
  });