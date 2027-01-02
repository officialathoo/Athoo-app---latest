import React from "react";
import { View } from "react-native";
import { AppText } from "@/components/design";
import { useTheme } from "@/context/ThemeContext";

interface ProviderMetricCardProps {
  label: string;
  value: string | number;
  tone?: "primary" | "danger" | "warning" | "success";
  testID?: string;
}

export function ProviderMetricCard({ label, value, tone = "primary", testID }: ProviderMetricCardProps) {
  const { theme } = useTheme();
  const statusColor = tone === "primary" ? theme.colors.brandHeading : theme.colors[tone];
  return (
    <View testID={testID} style={{ flex: 1, minWidth: 0, minHeight: 54, paddingHorizontal: 3 }}>
      <View style={{ alignItems: "center", justifyContent: "center", flex: 1, gap: 2 }}>
        <AppText variant="h3" style={{ color: statusColor }}>{value}</AppText>
        <AppText variant="caption" tone="secondary" align="center">{label}</AppText>
      </View>
    </View>
  );
}
