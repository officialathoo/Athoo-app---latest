import { Button } from "@/components/ui/Button";
import { AnimatedCard } from "@/components/ui/AnimatedCard";
import { Icon } from "@/components/ui/Icon";
import {
  type AppNotif,
  useNotifications,
} from "@/context/NotificationContext";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import type { AthooTheme } from "@/design/theme";
import { redesign } from "@/design/redesign";
import { responsiveContent } from "@/components/design";
import { router } from "expo-router";
import React, { useMemo, useState } from "react";
import {
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  SectionList,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

type Role = "customer" | "provider";
type Filter = "all" | "unread";

type NotificationVisual = {
  icon: string;
  color: string;
  label: string;
};

function notificationVisual(
  type: AppNotif["type"],
  theme: AthooTheme,
): NotificationVisual {
  const colors = theme.colors;
  const map: Record<AppNotif["type"], NotificationVisual> = {
    booking: { icon: "calendar", color: colors.primary, label: "Booking" },
    negotiation: { icon: "dollar-sign", color: colors.primary, label: "Negotiation" },
    message: { icon: "message-circle", color: colors.primary, label: "Message" },
    system: { icon: "shield", color: colors.primary, label: "Account" },
    success: { icon: "check-circle", color: colors.primary, label: "Update" },
    warning: { icon: "alert-triangle", color: colors.warning, label: "Important" },
    broadcast: { icon: "radio", color: colors.primary, label: "Job Alert" },
    premium: { icon: "crown", color: colors.primary, label: "Premium" },
    call: { icon: "phone-call", color: colors.primary, label: "Call" },
    refund: { icon: "rotate-ccw", color: colors.primary, label: "Refund" },
    withdrawal: { icon: "credit-card", color: colors.primary, label: "Withdrawal" },
    support: { icon: "headphones", color: colors.primary, label: "Support" },
    invoice: { icon: "file-text", color: colors.textSecondary, label: "Invoice" },
  };
  return map[type] || map.system;
}

type PeriodKey = "today" | "week" | "earlier";

function periodKey(timestamp: string): PeriodKey {
  const parsed = new Date(timestamp).getTime();
  if (!Number.isFinite(parsed)) return "earlier";
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  if (parsed >= dayStart.getTime()) return "today";
  const weekStart = dayStart.getTime() - 6 * 86400000;
  if (parsed >= weekStart) return "week";
  return "earlier";
}

export function NotificationsScreen({ role }: { role: Role }) {
  const { theme } = useTheme();
  const { translate: tr, formatNumber, textAlign, writingDirection, isUrdu } = useLang();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [filter, setFilter] = useState<Filter>("all");
  const [showClearConfirmation, setShowClearConfirmation] = useState(false);
  const [expandedMessageId, setExpandedMessageId] = useState<string | null>(null);

  const accent = theme.colors.primary;
  const accentText = theme.dark ? theme.colors.onLight : theme.colors.onBrand;
  const topPad = Platform.OS === "web" ? 67 : insets.top;
  const localizedText = { textAlign, writingDirection } as const;

  const {
    notifications,
    dismiss,
    clearAll,
    markAllRead,
    handleNotificationPress,
  } = useNotifications();

  const roleNotifications = useMemo(
    () => notifications.filter((notification) => !notification.role || notification.role === role),
    [notifications, role],
  );
  const unreadCount = useMemo(
    () => roleNotifications.filter((notification) => !notification.read).length,
    [roleNotifications],
  );
  const sections = useMemo(() => {
    const visible = filter === "unread"
      ? roleNotifications.filter((notification) => !notification.read)
      : roleNotifications;
    const grouped: Record<PeriodKey, AppNotif[]> = { today: [], week: [], earlier: [] };
    for (const notification of visible) grouped[periodKey(notification.timestamp)].push(notification);
    const order: Array<[PeriodKey, string]> = [
      ["today", tr("Today")],
      ["week", tr("This week")],
      ["earlier", tr("Earlier")],
    ];
    return order
      .map(([key, label]) => ({ key, label, data: grouped[key] }))
      .filter((section) => section.data.length > 0);
  }, [filter, roleNotifications]);

  const timeAgo = (timestamp: string) => {
    const parsed = new Date(timestamp).getTime();
    if (!Number.isFinite(parsed)) return "";
    const seconds = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
    if (seconds < 60) return tr("Just now");
    if (seconds < 3600) {
      return tr("{{count}} min ago", { count: formatNumber(Math.floor(seconds / 60)) });
    }
    if (seconds < 86400) {
      return tr("{{count}} hr ago", { count: formatNumber(Math.floor(seconds / 3600)) });
    }
    return tr("{{count}} day(s) ago", { count: formatNumber(Math.floor(seconds / 86400)) });
  };

  const clearTitle = tr("Clear notification inbox");
  const clearCopy = tr("Remove all notifications from your Athoo inbox? This does not change your push settings.");
  const confirmClear = () => {
    if (Platform.OS === "web") {
      setShowClearConfirmation(true);
      return;
    }
    Alert.alert(clearTitle, clearCopy, [
      { text: tr("Cancel"), style: "cancel" },
      { text: tr("Clear inbox"), style: "destructive", onPress: clearAll },
    ]);
  };

  const emptyTitle = filter === "unread" ? tr("No unread notifications") : tr("No notifications yet");
  const emptyCopy = filter === "unread"
    ? tr("You're caught up. New unread alerts will appear here.")
    : tr("Booking updates, messages, payments, calls and support replies will appear here.");

  return (
    <View style={[styles.screen, { paddingTop: topPad, backgroundColor: theme.colors.background }]}>
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={tr("Go back")}
          onPress={() => router.back()}
          style={({ pressed }) => [styles.headerButton, pressed && styles.pressed]}
        >
          <Icon name="arrow-left" size={19} color={theme.colors.text} />
        </Pressable>

        <View style={styles.headerCopy}>
          <Text style={[styles.headerTitle, localizedText]}>{tr("Notifications Inbox")}</Text>
          <Text style={[styles.headerSubtitle, localizedText]}>
            {tr("Updates that need your attention, in one place.")}
          </Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={tr("Notification preferences")}
          onPress={() => router.push("/notification-preferences" as any)}
          style={({ pressed }) => [
            styles.headerButton,
            { backgroundColor: theme.colors.surfaceAlt },
            pressed && styles.pressed,
          ]}
        >
          <Icon name="settings" size={19} color={accent} />
        </Pressable>
      </View>

      <SectionList
        sections={sections}
        keyExtractor={(item) => item.id}
        stickySectionHeadersEnabled={false}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={[styles.content, responsiveContent, { paddingBottom: insets.bottom + 34 }]}
        removeClippedSubviews
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={10}
        renderSectionHeader={({ section }) => (
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionLabel, localizedText]}>{section.label}</Text>
            <Text style={[styles.sectionCount, { color: accent }]}>{formatNumber(section.data.length)}</Text>
          </View>
        )}
        ListHeaderComponent={
          <View>
        <AnimatedCard direction="fade" style={styles.summaryMotion}>
          <View style={styles.summaryCard}>
            <View style={styles.summaryTop}>
              <View style={styles.summaryIcon}>
                <Icon name="bell" size={22} color={accent} />
              </View>
              <View style={styles.summaryCopy}>
                <Text style={[styles.summaryCount, { color: theme.colors.text }]}>
                  {formatNumber(unreadCount)}
                </Text>
                <Text style={[styles.summaryLabel, { color: theme.colors.text }]}>
                  {unreadCount === 1 ? tr("unread notification") : tr("unread notifications")}
                </Text>
              </View>
              <View style={styles.summaryTotal}>
                <Text style={[styles.summaryTotalValue, { color: theme.colors.text }]}>
                  {formatNumber(roleNotifications.length)}
                </Text>
                <Text style={[styles.summaryTotalLabel, { color: theme.colors.text }]}>{tr("Inbox")}</Text>
              </View>
            </View>

            <View style={styles.summaryActions}>
              <Pressable
                accessibilityRole="button"
                disabled={unreadCount === 0}
                onPress={markAllRead}
                style={({ pressed }) => [
                  styles.summaryAction,
                  unreadCount === 0 && styles.summaryActionDisabled,
                  pressed && unreadCount > 0 && styles.summaryActionPressed,
                ]}
              >
                <Icon name="check-circle" size={15} color={accent} />
                <Text style={[styles.summaryActionText, { color: theme.colors.text }]}>{tr("Mark all read")}</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                disabled={roleNotifications.length === 0}
                onPress={confirmClear}
                style={({ pressed }) => [
                  styles.summaryAction,
                  roleNotifications.length === 0 && styles.summaryActionDisabled,
                  pressed && roleNotifications.length > 0 && styles.summaryActionPressed,
                ]}
              >
                <Icon name="trash-2" size={15} color={theme.colors.danger} />
                <Text style={[styles.summaryActionText, { color: theme.colors.danger }]}>{tr("Clear inbox")}</Text>
              </Pressable>
            </View>
          </View>
        </AnimatedCard>

        <View style={styles.filterRow}>
          {([
            ["all", tr("All")],
            ["unread", tr("Unread")],
          ] as Array<[Filter, string]>).map(([value, label]) => {
            const active = filter === value;
            return (
              <Pressable
                key={value}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setFilter(value)}
                style={({ pressed }) => [
                  styles.filterButton,
                  {
                    backgroundColor: active ? theme.colors.infoSoft : theme.colors.surface,
                    borderColor: active ? accent : theme.colors.border,
                  },
                  pressed && styles.pressed,
                ]}
              >
                <Text style={[styles.filterText, { color: active ? accent : theme.colors.textSecondary }]}>
                  {label}
                </Text>
                {value === "unread" && unreadCount > 0 ? (
                  <View
                    style={[
                      styles.filterCount,
                      { backgroundColor: theme.colors.surfaceAlt },
                    ]}
                  >
                    <Text style={[styles.filterCountText, { color: theme.colors.text }]}>
                      {unreadCount > 99 ? "99+" : formatNumber(unreadCount)}
                    </Text>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>
          </View>
        }
        ListEmptyComponent={
          sections.length === 0 ? (
          <AnimatedCard direction="fade" style={styles.emptyMotion}>
            <View style={styles.emptyCard}>
              <View style={[styles.emptyIcon, { backgroundColor: theme.colors.surfaceAlt }]}>
                <Icon
                  name={filter === "unread" ? "check-circle" : "bell-off"}
                  size={32}
                  color={filter === "unread" ? theme.colors.success : theme.colors.textMuted}
                />
              </View>
              <Text style={[styles.emptyTitle, localizedText]}>{emptyTitle}</Text>
              <Text style={[styles.emptyCopy, localizedText]}>{emptyCopy}</Text>
              {filter === "unread" && roleNotifications.length > 0 ? (
                <Pressable
                  onPress={() => setFilter("all")}
                  style={({ pressed }) => [
                    styles.emptyAction,
                    { backgroundColor: accent },
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={[styles.emptyActionText, { color: accentText }]}>{tr("View all notifications")}</Text>
                </Pressable>
              ) : null}
            </View>
          </AnimatedCard>
          ) : null
        }
        renderItem={({ item: notification, index }) => {
              const visual = notificationVisual(notification.type, theme);
              const unread = !notification.read;
              const showFullMessage = expandedMessageId === notification.id;
              const canExpandMessage = notification.message.includes("\n") || notification.message.length > 110;
              return (
                <AnimatedCard
                  key={notification.id}
                  delay={Math.min(index * 38, 240)}
                  style={styles.itemMotion}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${notification.title}. ${notification.message}`}
                    accessibilityHint={tr("Opens the related Athoo screen")}
                    onPress={() => handleNotificationPress(notification)}
                    style={({ pressed }) => [
                      styles.notificationCard,
                      unread && {
                        borderColor: accent,
                        backgroundColor: theme.colors.elevated,
                      },
                      pressed && styles.cardPressed,
                    ]}
                  >
                    <View style={[styles.iconWrap, { backgroundColor: visual.color + "18" }]}>
                      <Icon name={visual.icon} size={17} color={visual.color} />
                    </View>

                    <View style={styles.copy}>
                      <View style={styles.metaRow}>
                        <Text
                          style={[
                            styles.itemTitle,
                            localizedText,
                            unread && styles.itemTitleUnread,
                          ]}
                          numberOfLines={2}
                        >
                          {notification.title}
                        </Text>
                        <Text style={styles.timeText}>{timeAgo(notification.timestamp)}</Text>
                      </View>

                      <Text
                        style={[styles.itemMessage, showFullMessage ? { textAlign: "auto", writingDirection: "auto" } : localizedText]}
                        numberOfLines={showFullMessage ? undefined : 2}
                      >
                        {notification.message}
                      </Text>

                      {canExpandMessage && (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ expanded: showFullMessage }}
                          style={styles.inlineAction}
                          onPress={(event) => {
                            event.stopPropagation();
                            setExpandedMessageId(showFullMessage ? null : notification.id);
                          }}
                        >
                          <Text style={[styles.openHintText, { color: accent }, localizedText]}>
                            {showFullMessage ? (isUrdu ? "کم دکھائیں" : "Show less") : (isUrdu ? "پورا پیغام پڑھیں" : "Read full message")}
                          </Text>
                        </Pressable>
                      )}

                      <View style={styles.itemFooter}>
                        <View style={styles.openHint}>
                          <Text style={[styles.openHintText, { color: accent }, localizedText]} numberOfLines={1}>
                            {notification.actionLabel || tr("View details")}
                          </Text>
                          <Icon name="arrow-right" size={11} color={accent} />
                        </View>
                        {unread ? (
                          <View style={[styles.unreadStatus, { backgroundColor: theme.colors.infoSoft }]}>
                            <Text style={[styles.unreadStatusText, { color: accent }]}>
                              {tr("New")}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    </View>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={tr("Dismiss {{title}}", { title: notification.title })}
                      onPress={(event) => {
                        event.stopPropagation();
                        dismiss(notification.id);
                      }}
                      style={({ pressed }) => [styles.dismissButton, pressed && styles.pressed]}
                    >
                      <Icon name="x" size={13} color={theme.colors.textMuted} />
                    </Pressable>
                  </Pressable>
                </AnimatedCard>
              );
        }}
      />
      <Modal
        transparent
        visible={showClearConfirmation}
        onRequestClose={() => setShowClearConfirmation(false)}
      >
        <View style={styles.confirmOverlay}>
          <ScrollView style={styles.confirmPanel} contentContainerStyle={styles.confirmContent} accessibilityViewIsModal>
            <Text accessibilityRole="header" style={[styles.headerTitle, localizedText]}>{clearTitle}</Text>
            <Text style={[styles.confirmCopy, localizedText]}>{clearCopy}</Text>
            <View style={styles.summaryActions}>
              <Button title={tr("Cancel")} variant="outline" style={styles.confirmButton} onPress={() => setShowClearConfirmation(false)} />
              <Button
                title={tr("Clear inbox")}
                variant="danger"
                style={styles.confirmButton}
                onPress={() => {
                  setShowClearConfirmation(false);
                  clearAll();
                }}
              />
            </View>
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

function createStyles(theme: AthooTheme) {
  return StyleSheet.create({
    screen: { flex: 1 },
    confirmOverlay: { flex: 1, alignItems: "center", justifyContent: "center", padding: 16, backgroundColor: theme.colors.overlay },
    confirmPanel: { flexGrow: 0, width: "100%", maxWidth: 420, maxHeight: "90%", backgroundColor: theme.colors.surface, borderRadius: theme.radius.lg },
    confirmContent: { padding: 16, gap: 12 },
    confirmCopy: { ...theme.typography.body, color: theme.colors.textSecondary },
    confirmButton: { flexGrow: 1, flexBasis: 112, minWidth: 0, paddingHorizontal: 10 },
    /* Header — compact, aligned to content margins */
    header: {
      minHeight: 62,
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: redesign.layout.compactHorizontalPadding,
      paddingVertical: 9,
      backgroundColor: theme.colors.surface,
      borderBottomWidth: redesign.visual.cardBorderWidth,
      borderBottomColor: theme.colors.border,
    },
    headerButton: {
      width: redesign.control.iconButtonSize,
      height: redesign.control.iconButtonSize,
      borderRadius: theme.radius.md,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: theme.colors.surfaceAlt,
      borderWidth: redesign.visual.cardBorderWidth,
      borderColor: theme.colors.border,
    },
    headerCopy: { flex: 1, minWidth: 0 },
    headerTitle: { ...theme.typography.h2, color: theme.colors.text, letterSpacing: -0.25 },
    headerSubtitle: { marginTop: 1, ...theme.typography.caption, color: theme.colors.textMuted },

    /* Content rhythm — uniform 16px margins, 10px gaps */
    content: { padding: redesign.layout.compactHorizontalPadding, gap: 10 },

    /* Summary box — compact */
    summaryMotion: { width: "100%" },
    summaryCard: {
      borderRadius: theme.radius.xl,
      padding: 12,
      gap: 12,
      backgroundColor: theme.colors.surface,
      borderWidth: redesign.visual.cardBorderWidth,
      borderColor: theme.colors.border,
    },
    summaryTop: { flexDirection: "row", alignItems: "center", gap: 10 },
    summaryIcon: {
      width: 34,
      height: 34,
      borderRadius: theme.radius.md,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: theme.colors.surfaceAlt,
    },
    summaryCopy: { flex: 1, minWidth: 0 },
    summaryCount: { ...theme.typography.h3 },
    summaryLabel: {
      marginTop: 0,
      ...theme.typography.caption,
      fontFamily: theme.typography.label.fontFamily,
      opacity: 0.88,
    },
    summaryTotal: { alignItems: "flex-end", maxWidth: "32%" },
    summaryTotalValue: { ...theme.typography.h3 },
    summaryTotalLabel: {
      marginTop: 1,
      ...theme.typography.caption,
      fontFamily: theme.typography.label.fontFamily,
      opacity: 0.82,
    },
    summaryActions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    summaryAction: {
      flexGrow: 1,
      flexBasis: 116,
      minWidth: 0,
      minHeight: redesign.control.compactHeight,
      paddingVertical: 6,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 5,
      paddingHorizontal: 10,
      borderRadius: theme.radius.md,
      borderWidth: redesign.visual.cardBorderWidth,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surfaceAlt,
    },
    summaryActionDisabled: { opacity: redesign.visual.disabledOpacity },
    summaryActionPressed: { opacity: 0.78, transform: [{ scale: redesign.visual.pressedScale }] },
    summaryActionText: {
      ...theme.typography.caption,
      fontFamily: theme.typography.label.fontFamily,
      fontWeight: "700",
      flexShrink: 1,
      textAlign: "center",
    },

    /* Filters — compact pills */
    filterRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 10 },
    filterButton: {
      minHeight: redesign.control.compactHeight,
      maxWidth: "100%",
      paddingVertical: 6,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
      paddingHorizontal: 14,
      borderRadius: theme.radius.pill,
      borderWidth: redesign.visual.cardBorderWidth,
    },
    filterText: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, flexShrink: 1 },
    filterCount: {
      minWidth: 18,
      height: 18,
      borderRadius: 9,
      paddingHorizontal: 5,
      alignItems: "center",
      justifyContent: "center",
    },
    filterCountText: { fontSize: 9, fontWeight: "900" },

    /* Section heading */
    sectionHeader: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingTop: 8,
      paddingBottom: 2,
    },
    sectionLabel: {
      ...theme.typography.caption,
      color: theme.colors.textSecondary,
      fontWeight: "800",
      textTransform: "uppercase",
      letterSpacing: 0.5,
    },
    sectionCount: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, fontWeight: "900" },

    /* Notification card — compact, flat, uniform grid */
    itemMotion: { width: "100%" },
    notificationCard: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 10,
      padding: 10,
      borderRadius: theme.radius.lg,
      backgroundColor: theme.colors.surface,
      borderWidth: redesign.visual.cardBorderWidth,
      borderColor: theme.colors.border,
    },
    cardPressed: { opacity: 0.86, transform: [{ scale: redesign.visual.pressedScale }] },
    iconWrap: {
      width: 32,
      height: 32,
      borderRadius: theme.radius.md,
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
      marginTop: 1,
    },
    copy: { flex: 1, minWidth: 0 },
    metaRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: 8,
    },
    itemTitle: {
      flex: 1,
      minWidth: 0,
      ...theme.typography.label,
      color: theme.colors.text,
    },
    itemTitleUnread: { fontWeight: "900" },
    timeText: { marginTop: 2, ...theme.typography.caption, color: theme.colors.textMuted, flexShrink: 0 },
    itemMessage: {
      marginTop: 2,
      ...theme.typography.body,
      color: theme.colors.textSecondary,
      lineHeight: 16,
    },
    itemFooter: {
      marginTop: 4,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      minHeight: 20,
    },
    inlineAction: { minHeight: redesign.control.compactHeight, justifyContent: "center", alignSelf: "flex-start" },
    openHint: { flexDirection: "row", alignItems: "center", gap: 4, minWidth: 0, flexShrink: 1 },
    openHintText: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, flexShrink: 1 },
    unreadStatus: {
      minHeight: 20,
      paddingHorizontal: 8,
      borderRadius: theme.radius.pill,
      alignItems: "center",
      justifyContent: "center",
    },
    unreadStatusText: {
      ...theme.typography.caption,
      fontFamily: theme.typography.label.fontFamily,
      fontSize: 10.5,
      fontWeight: "800",
    },
    dismissButton: {
      width: redesign.control.iconButtonSize,
      height: redesign.control.iconButtonSize,
      borderRadius: theme.radius.md,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: theme.colors.surfaceAlt,
      flexShrink: 0,
    },
    pressed: { opacity: 0.78, transform: [{ scale: redesign.visual.pressedScale }] },

    /* Empty state */
    emptyMotion: { width: "100%" },
    emptyCard: {
      minHeight: 240,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 24,
      paddingVertical: 28,
      borderRadius: theme.radius.xl,
      borderWidth: redesign.visual.cardBorderWidth,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface,
    },
    emptyIcon: {
      width: 56,
      height: 56,
      borderRadius: theme.radius.lg,
      alignItems: "center",
      justifyContent: "center",
      marginBottom: 12,
    },
    emptyTitle: { ...theme.typography.h2, color: theme.colors.text, textAlign: "center" },
    emptyCopy: {
      marginTop: 6,
      ...theme.typography.body,
      color: theme.colors.textSecondary,
      textAlign: "center",
      maxWidth: 340,
    },
    emptyAction: {
      minHeight: 44,
      marginTop: 14,
      paddingHorizontal: 14,
      borderRadius: theme.radius.md,
      alignItems: "center",
      justifyContent: "center",
    },
    emptyActionText: { ...theme.typography.label, fontSize: 13 },
  });
}
