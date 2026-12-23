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
    <Pressable disabled={!navigable} accessibilityRole={navigable ? "button" : undefined} onPress={() => void open()}
      style={({ pressed }) => [styles.card, { borderRadius: theme.radius.md, opacity: pressed ? 0.9 : 1 }]}>
      <LinearGradient colors={[colorOr(banner.bgColorFrom, "#1A6EE0"), colorOr(banner.bgColorTo, "#0D4BA0")]}
        start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.content}>
        <View style={styles.copy}>
          <Text style={[styles.title, { textAlign, writingDirection }]}>{banner.title}</Text>
          {banner.subtitle ? <Text style={[styles.subtitle, { textAlign, writingDirection }]}>{banner.subtitle}</Text> : null}
        </View>
        <View style={styles.media}>
          <PrivateImage objectPath={banner.imageUrl} style={styles.image}
            fallback={<Icon name={banner.iconName || "star"} size={22} color="#FFF" />} />
        </View>
        {navigable ? <Icon name={external ? "external-link" : "chevron-right"} size={16} color="#FFF" /> : null}
      </LinearGradient>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { overflow: "hidden" },
  content: { flexDirection: "row", minHeight: 92, alignItems: "center", padding: 12, gap: 8 },
  copy: { flex: 1, minWidth: 0, padding: 8, gap: 4, borderRadius: 8, backgroundColor: "rgba(15, 23, 42, 0.82)" },
  title: { color: "#FFF", fontWeight: "700", fontSize: 15 },
  subtitle: { color: "#F1F5F9", fontSize: 12, lineHeight: 17 },
  media: { width: 68, height: 64, flexShrink: 0, alignItems: "center", justifyContent: "center", backgroundColor: "#334155", borderRadius: 8, overflow: "hidden" },
  image: { width: "100%", height: "100%" },
});
