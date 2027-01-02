import { Icon } from "@/components/ui/Icon";
import { useTheme } from "@/context/ThemeContext";
import { Tabs } from "expo-router";
import React from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLang } from "@/context/LanguageContext";
import { redesign } from "@/design/redesign";

function UnreadBadge({ count, backgroundColor }: { count: number; backgroundColor: string }) {
  const { theme } = useTheme();
  if (count <= 0) return null;
  return (
    <View style={[styles.badge, { backgroundColor }]}>
      <Text style={[styles.badgeText, { color: theme.colors.onDanger }]}>{count > 9 ? "9+" : String(count)}</Text>
    </View>
  );
}

export default function CustomerTabLayout() {
  const { t, isUrdu, writingDirection } = useLang();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const safeBottom = Platform.OS === "web"
    ? 20
    : Math.max(insets.bottom, Platform.OS === "android" ? 8 : 6);
  const tabHeight = redesign.control.tabBarContentHeight + safeBottom;
  const tabPadBottom = safeBottom;
  const activeTabStyle = {
    backgroundColor: theme.colors.brandAccent,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.colors.brandAccent,
  };

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: theme.colors.brandAccent,
        tabBarInactiveTintColor: theme.colors.brandHeroMuted,
        headerShown: false,
        tabBarHideOnKeyboard: true,
        tabBarStyle: {
          backgroundColor: theme.colors.brandNavigation,
          borderTopWidth: redesign.visual.cardBorderWidth,
          borderTopColor: theme.colors.brandHero,
          height: tabHeight,
          paddingBottom: tabPadBottom,
          paddingTop: 6,
          ...theme.shadows.md,
        },
        tabBarItemStyle: {
          minHeight: redesign.control.standardHeight,
          paddingVertical: 2,
        },
        tabBarLabelStyle: {
          ...theme.typography.caption,
          fontFamily: isUrdu ? undefined : theme.typography.label.fontFamily,
          writingDirection,
          flexShrink: 0,
          marginTop: 2,
        },
      }}
    >
      <Tabs.Screen name="home" options={{ title: t.home, tabBarIcon: ({ color, focused }) => (
        <View style={[styles.iconWrap, focused && activeTabStyle]}><Icon name="home" size={theme.iconSize.md} color={focused ? theme.colors.brandAccentInk : color} /></View>
      ) }} />
      <Tabs.Screen name="search" options={{ title: t.search, tabBarIcon: ({ color, focused }) => (
        <View style={[styles.iconWrap, focused && activeTabStyle]}><Icon name="search" size={theme.iconSize.md} color={focused ? theme.colors.brandAccentInk : color} /></View>
      ) }} />
      <Tabs.Screen name="bookings" options={{ title: t.bookings, tabBarIcon: ({ color, focused }) => (
        <View style={[styles.iconWrap, focused && activeTabStyle]}><Icon name="calendar" size={theme.iconSize.md} color={focused ? theme.colors.brandAccentInk : color} /></View>
      ) }} />
      <Tabs.Screen name="chat" options={{ title: t.chat, tabBarIcon: ({ color, focused }) => (
        <View style={[styles.iconWrap, focused && activeTabStyle]}><Icon name="message-circle" size={theme.iconSize.md} color={focused ? theme.colors.brandAccentInk : color} /></View>
      ) }} />
      <Tabs.Screen name="profile" options={{ title: t.profile, tabBarIcon: ({ color, focused }) => (
        <View style={[styles.iconWrap, focused && activeTabStyle]}>
          <Icon name="user" size={theme.iconSize.md} color={focused ? theme.colors.brandAccentInk : color} />
        </View>
      ) }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  iconWrap: {
    position: "relative",
    width: redesign.control.iconButtonSize,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    top: -4,
    right: -6,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 3,
  },
  badgeText: { fontSize: 9, fontWeight: "800" },
});
