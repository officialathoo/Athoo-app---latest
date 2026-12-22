import { AnimatedCard } from "@/components/ui/AnimatedCard";
import { Icon } from "@/components/ui/Icon";
import { brandConfig } from "@/config/brand";
import { runtimeConfig } from "@/config/runtime";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import type { AthooTheme } from "@/design/theme";
import React, { useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";

type InviteFriendsCardProps = {
  role: "customer" | "provider";
  referralCode?: string | null;
  referralCount?: number | null;
  delay?: number;
};

export function InviteFriendsCard({
  referralCode,
  referralCount = 0,
  delay = 80,
}: InviteFriendsCardProps) {
  const { theme } = useTheme();
  const { t, translate: tr } = useLang();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [sharing, setSharing] = useState(false);
  const sharingRef = useRef(false);

  const code = String(referralCode || "").trim().toUpperCase();
  if (!code) return null;

  const count = Math.max(0, Number(referralCount || 0));

  const handleShare = async () => {
    if (sharingRef.current) return;

    sharingRef.current = true;
    setSharing(true);
    try {
      const downloadSuffix = runtimeConfig.app.downloadUrl
        ? ` Download: ${runtimeConfig.app.downloadUrl}`
        : "";
      await Share.share({
        title: `Join ${brandConfig.displayName}`,
        message:
          `Join ${brandConfig.displayName} - Pakistan's home services app. ` +
          `Use my referral code ${code} when you sign up.${downloadSuffix}`,
      });
    } catch {
      Alert.alert(
        tr("Unable to share"),
        tr("Athoo could not open the share sheet. Please try again."),
      );
    } finally {
      sharingRef.current = false;
      setSharing(false);
    }
  };

  return (
    <AnimatedCard delay={delay} style={styles.motion}>
      <View style={styles.row}>
        <Icon name="gift" size={20} color={theme.colors.primary} />
        <View style={styles.details}>
          <Text style={styles.title}>{t.inviteFriends}</Text>
          <Text style={styles.subtitle}>{count} {t.referred}</Text>
          <Text selectable style={styles.code}>
            {tr("YOUR REFERRAL CODE")}: {code}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={tr("Share referral invite")}
          accessibilityState={{ busy: sharing }}
          disabled={sharing}
          onPress={() => void handleShare()}
          style={({ pressed }) => [styles.shareButton, pressed && styles.pressed]}
        >
          {sharing ? (
            <ActivityIndicator size="small" color={theme.colors.primary} />
          ) : (
            <Icon name="share-2" size={17} color={theme.colors.primary} />
          )}
        </Pressable>
      </View>
    </AnimatedCard>
  );
}

function createStyles(theme: AthooTheme) {
  return StyleSheet.create({
    motion: { marginHorizontal: 14, marginVertical: 10 },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingVertical: 12,
      paddingHorizontal: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
    },
    details: { flex: 1, minWidth: 0, gap: 2 },
    title: { ...theme.typography.bodyStrong, color: theme.colors.text },
    subtitle: { ...theme.typography.caption, color: theme.colors.textSecondary },
    code: { ...theme.typography.caption, color: theme.colors.text },
    shareButton: {
      minWidth: 48,
      minHeight: 48,
      alignItems: "center",
      justifyContent: "center",
    },
    pressed: { opacity: 0.7 },
  });
}
