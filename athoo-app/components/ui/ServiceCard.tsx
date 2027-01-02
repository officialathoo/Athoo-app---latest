import { Icon } from "@/components/ui/Icon";
import React from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { AppText } from "@/components/design";
import { useTheme } from "@/context/ThemeContext";
import { useLang } from "@/context/LanguageContext";
import { ServiceCategory } from "@/data/services";
import { getCategoryAppearance } from "@/utils/categoryAppearance";

interface ServiceCardProps {
  service: ServiceCategory;
  onPress: () => void;
  size?: "sm" | "md";
  layout?: "tile" | "directory";
  testID?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
}

export function ServiceCard({
  service,
  onPress,
  size = "md",
  layout = "tile",
  testID,
  accessibilityLabel,
  accessibilityHint,
}: ServiceCardProps) {
  const { isUrdu } = useLang();
  const { theme } = useTheme();
  const directory = layout === "directory";
  const isSmall = size === "sm";
  const appearance = getCategoryAppearance(service, theme);
  const displayName = isUrdu ? service.nameUrdu || service.name : service.name;

  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? `${displayName} service`}
      accessibilityHint={accessibilityHint ?? "Opens available service providers"}
      style={({ pressed }) => [
        styles.card,
        {
          width: directory ? "100%" : isSmall ? 70 : 82,
          minHeight: directory ? 80 : isSmall ? 86 : 96,
          paddingHorizontal: isSmall ? theme.spacing.xs : theme.spacing.sm,
          paddingVertical: isSmall ? theme.spacing.sm : theme.spacing.md,
          borderRadius: theme.radius.md,
          gap: theme.spacing.xs,
          backgroundColor: pressed ? appearance.selectedBackground : directory ? appearance.selectedBackground : theme.colors.surface,
          borderColor: pressed ? appearance.accent : directory ? appearance.accent + "55" : theme.colors.border,
        },
        pressed && styles.pressed,
      ]}
    >
      <View
        style={[
          styles.iconBg,
          {
            width: isSmall ? 38 : 44,
            height: isSmall ? 38 : 44,
            borderRadius: theme.radius.sm,
            backgroundColor: appearance.accent,
          },
        ]}
      >
        <Icon
          name={service.icon as any}
          size={isSmall ? 17 : 20}
          color={appearance.onAccent}
          strokeWidth={2.2}
        />
      </View>

      <AppText
        variant="caption"
        numberOfLines={directory ? undefined : 2}
        accessibilityLabel={displayName}
        align="center"
        style={[
          styles.name,
          { color: theme.colors.text },
          isUrdu && styles.urduText,
          isSmall && styles.smallName,
        ]}
      >
        {displayName}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    alignItems: "center",
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  pressed: {
    opacity: 0.92,
    transform: [{ scale: 0.985 }],
  },
  iconBg: {
    alignItems: "center",
    justifyContent: "center",
  },
  name: {
    minHeight: 30,
    fontWeight: "600",
    lineHeight: 15,
  },
  smallName: {
    fontSize: 10,
    lineHeight: 13,
  },
  urduText: {
    writingDirection: "rtl",
  },
});