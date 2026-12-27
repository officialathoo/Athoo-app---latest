import React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { useTheme } from "@/context/ThemeContext";
import { AppText } from "./AppText";
import { Skeleton } from "./Skeleton";

/** Placeholder for list data only; never replaces action or upload progress. */
export function ScreenListSkeleton({ label, count = 3, style }: {
  label: string;
  count?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const { theme } = useTheme();
  return (
    <View style={[{ width: "100%", gap: 10 }, style]} accessibilityRole="progressbar" accessibilityLabel={label}>
      {Array.from({ length: Math.max(1, Math.min(count, 4)) }, (_, index) => (
        <View key={index} style={{ backgroundColor: theme.colors.surface, borderColor: theme.colors.border, borderWidth: 1, borderRadius: theme.radius.lg, padding: 14, gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Skeleton width={30} height={30} radius={8} />
            <View style={{ flex: 1, gap: 7 }}>
              <Skeleton width="72%" height={15} />
              <Skeleton width="48%" height={11} />
            </View>
            <Skeleton width={54} height={20} radius={10} />
          </View>
          <Skeleton width="88%" height={10} />
        </View>
      ))}
      <AppText variant="caption" tone="secondary" align="center">{label}</AppText>
    </View>
  );
}
