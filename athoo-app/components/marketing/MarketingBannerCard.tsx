import { LinearGradient } from "expo-linear-gradient";
import { router } from "expo-router";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Icon } from "@/components/ui/Icon";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import { useToast } from "@/context/ToastContext";
import { normalizeSafeActionLink, openSafeActionLink } from "@/services/safeLinks";
import { PrivateImage } from "@/services/storage";

export type MarketingBanner = {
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

function colorOr(value: string, fallback: string) {
  return /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

export function MarketingBannerCard({ banner, audience }: { banner: MarketingBanner; audience: "customer" | "provider" }) {
  const { theme } = useTheme();
  const { translate: tr, textAlign, writingDirection } = useLang();
  const { showError } = useToast();
  const external = banner.linkType === "url" && normalizeSafeActionLink(banner.linkTarget)?.kind === "external";
  const navigable = external || (audience === "customer"
    && (banner.linkType === "booking" || (banner.linkType === "category" && Boolean(banner.linkTarget))));

  const open = async () => {
    if (external) {
      try {
        if (await openSafeActionLink(router, banner.linkTarget)) return;
      } catch {
        // Keep the user on the banner when the system cannot open this link.
      }
      showError(tr("Unable to open link"));
    } else if (banner.linkType === "category" && banner.linkTarget) {
      router.push({ pathname: "/(customer)/service-providers", params: { serviceId: banner.linkTarget } });
    } else if (banner.linkType === "booking") {
      router.push("/(customer)/book-service");
    }
  };

  return (
    <Pressable disabled={!navigable} accessibilityRole={navigable ? "button" : undefined} accessibilityLabel={banner.title} onPress={() => void open()}
      style={({ pressed }) => [styles.card, { borderRadius: theme.radius.md, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, opacity: pressed ? 0.88 : 1 }]}>
      <LinearGradient colors={[colorOr(banner.bgColorFrom, "#1A6EE0"), colorOr(banner.bgColorTo, "#0D4BA0")]}
        start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.accent} />
      <View style={[styles.content, { flexDirection: writingDirection === "rtl" ? "row-reverse" : "row" }]}>
        <View style={styles.copy}>
          <Text style={[styles.title, { color: theme.colors.text, textAlign, writingDirection }]}>{banner.title}</Text>
          {banner.subtitle ? <Text style={[styles.subtitle, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>{banner.subtitle}</Text> : null}
          {navigable ? <View style={[styles.action, { flexDirection: writingDirection === "rtl" ? "row-reverse" : "row" }]}>
             <Text style={[styles.actionText, { color: theme.colors.primary }]}>{tr("View details")}</Text>
             <Icon name={external ? "external-link" : "chevron-right"} size={14} color={theme.colors.primary} />
          </View> : null}
        </View>
        <LinearGradient colors={[colorOr(banner.bgColorFrom, "#1A6EE0"), colorOr(banner.bgColorTo, "#0D4BA0")]}
          start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.media}>
          <PrivateImage objectPath={banner.imageUrl} style={styles.image}
            fallback={<View style={styles.iconBacking}><Icon name={banner.iconName || "star"} size={27} color="#FFF" /></View>} />
        </LinearGradient>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { overflow: "hidden", borderWidth: 1 },
  accent: { height: 3 },
  content: { minHeight: 106, alignItems: "center", padding: 14, gap: 12 },
  copy: { flex: 1, minWidth: 0, gap: 5 },
  title: { fontWeight: "700", fontSize: 16, lineHeight: 22 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  action: { alignItems: "center", gap: 4, marginTop: 2 },
  actionText: { fontWeight: "600", fontSize: 12 },
  media: { width: 76, height: 76, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: 12, overflow: "hidden" },
  iconBacking: { width: 46, height: 46, alignItems: "center", justifyContent: "center", borderRadius: 23, backgroundColor: "rgba(15,23,42,0.75)" },
  image: { width: "100%", height: "100%" },
});
