import React, { useCallback, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppCard, AppText, ScreenHeader, ScreenListSkeleton, responsiveContent } from "@/components/design";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import { redesign } from "@/design/redesign";
import { radius } from "@/design/tokens";
import { api } from "@/services/api";
import { apiErrorToMessage } from "@/lib/apiError";

type Role = "customer" | "provider";

type Ticket = {
  id: string;
  subject: string;
  message: string;
  status: string;
  priority?: string;
  createdAt: string;
};

type Reply = {
  id: string;
  note: string;
  createdAt: string;
  adminName?: string;
};

function normalizeStatus(status: string) {
  return String(status || "open").trim().toLowerCase();
}

export function SupportTicketsScreen({ role }: { role: Role }) {
  const { theme } = useTheme();
  const { translate: tr, formatDate, textAlign } = useLang();
  const insets = useSafeAreaInsets();
  const contactRoute = `/${role === "provider" ? "(provider)" : "(customer)"}/contact-support` as any;
  const accent = role === "provider" ? theme.colors.secondary : theme.colors.primary;

  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [listError, setListError] = useState("");
  const [selected, setSelected] = useState<Ticket | null>(null);
  const [replies, setReplies] = useState<Reply[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const ticketsLoadInFlightRef = useRef(false);
  const detailRequestRef = useRef<object | null>(null);
  const ticketsLoadedRef = useRef(false);
  const ticketsLastLoadedAtRef = useRef(0);

  const statusStyles = useMemo(() => ({
    open: { bg: theme.colors.infoSoft, color: theme.colors.info },
    in_progress: { bg: theme.colors.warningSoft, color: theme.colors.warning },
    resolved: { bg: theme.colors.successSoft, color: theme.colors.success },
    closed: { bg: theme.colors.surfaceAlt, color: theme.colors.textSecondary },
  }), [theme]);

  const statusLabel = useCallback((value: string) => {
    const normalized = normalizeStatus(value);
    if (normalized === "in_progress") return tr("In progress");
    if (normalized === "resolved") return tr("Resolved");
    if (normalized === "closed") return tr("Closed");
    return tr("Open");
  }, [tr]);

  const loadTickets = useCallback(async (
    mode: "initial" | "refresh" | "retry" | "background" = "initial"
  ) => {
    if (ticketsLoadInFlightRef.current) return;
    ticketsLoadInFlightRef.current = true;

    const showInitialLoader =
      (mode === "initial" || mode === "retry") && !ticketsLoadedRef.current;

    if (showInitialLoader) setLoading(true);
    if (mode === "refresh") setRefreshing(true);
    if (mode !== "background") setListError("");

    try {
      const response = await api.getMySupportTickets();
      setTickets(Array.isArray(response.tickets) ? response.tickets : []);
      setListError("");
      ticketsLoadedRef.current = true;
      ticketsLastLoadedAtRef.current = Date.now();
    } catch (caught) {
      if (mode !== "background") {
        setListError(tr(apiErrorToMessage(caught, "We couldn't load your support tickets. Please try again.")));
      }
    } finally {
      ticketsLoadInFlightRef.current = false;
      if (showInitialLoader) setLoading(false);
      if (mode === "refresh") setRefreshing(false);
    }
  }, [tr]);

  useFocusEffect(
    useCallback(() => {
      if (!ticketsLoadedRef.current) {
        void loadTickets("initial");
        return;
      }

      if (Date.now() - ticketsLastLoadedAtRef.current >= 30_000) {
        void loadTickets("background");
      }
    }, [loadTickets])
  );

  const loadDetail = useCallback(async (ticket: Ticket) => {
    const request = {};
    detailRequestRef.current = request;
    setSelected(ticket);
    setReplies([]);
    setDetailError("");
    setDetailLoading(true);
    try {
      const response = await api.getSupportTicketDetail(ticket.id);
      if (detailRequestRef.current === request) setReplies(Array.isArray(response.replies) ? response.replies : []);
    } catch (caught) {
      if (detailRequestRef.current === request) setDetailError(tr(apiErrorToMessage(caught, "We couldn't load this conversation. Please try again.")));
    } finally {
      if (detailRequestRef.current === request) setDetailLoading(false);
    }
  }, [tr]);

  if (selected) {
    const status = normalizeStatus(selected.status);
    const badge = statusStyles[status as keyof typeof statusStyles] || statusStyles.open;
    return (
      <View style={[styles.screen, { backgroundColor: theme.colors.background }]}>
        <ScreenHeader
          title={selected.subject || tr("Support ticket")}
          subtitle={statusLabel(status)}
          onBack={() => { detailRequestRef.current = null; setSelected(null); }}
          right={
            <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
              <AppText variant="caption" style={{ color: badge.color }}>{statusLabel(status)}</AppText>
            </View>
          }
        />
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={[styles.detailContent, responsiveContent, { paddingBottom: insets.bottom + 36 }]}
        >
          <AppCard elevated={false}>
            <View style={styles.messageHeader}>
              <View style={[styles.avatar, { backgroundColor: theme.colors.infoSoft }]}>
                <Icon name="user" size={17} color={theme.colors.primary} />
              </View>
              <View style={styles.flex}>
                <AppText variant="label">{tr("You")}</AppText>
                <AppText variant="caption" tone="muted">{formatDate(selected.createdAt)}</AppText>
              </View>
            </View>
            <AppText tone="secondary" style={styles.messageBody}>{selected.message}</AppText>
          </AppCard>

          {detailLoading ? (
            <ScreenListSkeleton label={tr("Loading replies…")} count={2} />
          ) : detailError ? (
            <AppCard elevated={false} style={{ backgroundColor: theme.colors.dangerSoft }}>
              <View style={styles.errorRow} accessibilityRole="alert">
                <Icon name="alert-circle" size={20} color={theme.colors.danger} />
                <AppText variant="caption" tone="danger" style={styles.flex}>{detailError}</AppText>
              </View>
              <Button title={tr("Try again")} onPress={() => void loadDetail(selected)} variant="outline" fullWidth style={{ marginTop: 12 }} />
            </AppCard>
          ) : replies.length === 0 ? (
            <AppCard elevated={false} style={{ backgroundColor: theme.colors.surfaceAlt }}>
              <View style={styles.emptyInline}>
                <Icon name="clock" size={24} color={theme.colors.textMuted} />
                <AppText variant="bodyStrong" align="center">{tr("Awaiting support response")}</AppText>
                <AppText variant="caption" tone="secondary" align="center">
                  {tr("We will notify you when the support team replies.")}
                </AppText>
              </View>
            </AppCard>
          ) : (
            replies.map((reply, index) => (
              <AppCard
                key={`${reply.id}-${index}`}
                elevated={false}
                style={{ backgroundColor: theme.colors.successSoft, borderColor: theme.colors.success }}
              >
                <View style={styles.messageHeader}>
                  <View style={[styles.avatar, { backgroundColor: theme.colors.surface }]}>
                    <Icon name="headphones" size={17} color={theme.colors.success} />
                  </View>
                  <View style={styles.flex}>
                    <AppText variant="label" style={{ color: theme.colors.success }}>{reply.adminName || tr("Support team")}</AppText>
                    <AppText variant="caption" tone="muted">{formatDate(reply.createdAt)}</AppText>
                  </View>
                </View>
                <AppText style={styles.messageBody}>{reply.note}</AppText>
              </AppCard>
            ))
          )}
        </ScrollView>
      </View>
    );
  }

  const countLabel = tr("{{count}} support ticket(s)", { count: tickets.length });

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.background }]}>
      <ScreenHeader
        title={tr("My support tickets")}
        subtitle={!loading && (!listError || tickets.length > 0) ? countLabel : undefined}
        right={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={tr("Create a new support ticket")}
            onPress={() => router.push(contactRoute)}
            style={({ pressed }) => [styles.newButton, { backgroundColor: accent }, pressed && styles.pressed]}
          >
            <Icon name="plus" size={19} color={theme.colors.white} />
          </Pressable>
        }
      />

      {loading ? (
        <ScreenListSkeleton label={tr("Loading support tickets…")} style={[responsiveContent, { padding: 16 }]} />
      ) : listError && tickets.length === 0 ? (
        <View style={[styles.fullCenter, responsiveContent]}>
          <View style={[styles.largeIcon, { backgroundColor: theme.colors.dangerSoft }]}>
            <Icon name="wifi-off" size={32} color={theme.colors.danger} />
          </View>
          <AppText variant="h2" align="center">{tr("Unable to load tickets")}</AppText>
          <AppText tone="secondary" align="center" style={styles.centerCopy}>{listError}</AppText>
          <Button title={tr("Try again")} onPress={() => void loadTickets("retry")} fullWidth style={styles.actionWidth} />
        </View>
      ) : tickets.length === 0 ? (
        <View style={[styles.fullCenter, responsiveContent]}>
          <View style={[styles.largeIcon, { backgroundColor: theme.colors.infoSoft }]}>
            <Icon name="message-circle" size={34} color={accent} />
          </View>
          <AppText variant="h2" align="center">{tr("No support tickets yet")}</AppText>
          <AppText tone="secondary" align="center" style={styles.centerCopy}>
            {tr("Create a support request and you can track every reply here.")}
          </AppText>
          <Button title={tr("Contact support")} onPress={() => router.push(contactRoute)} fullWidth style={styles.actionWidth} />
        </View>
      ) : (
        <ScrollView
          showsVerticalScrollIndicator={false}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void loadTickets("refresh")} tintColor={accent} colors={[accent]} />}
          contentContainerStyle={[styles.list, responsiveContent, { paddingBottom: insets.bottom + 36 }]}
        >
          {listError ? (
            <View style={[styles.compactError, { backgroundColor: theme.colors.warningSoft }]} accessibilityRole="alert">
              <Icon name="alert-triangle" size={17} color={theme.colors.warning} />
              <AppText variant="caption" style={[styles.flex, { color: theme.colors.warning }]}>{listError}</AppText>
            </View>
          ) : null}

          {tickets.map((ticket, index) => {
            const status = normalizeStatus(ticket.status);
            const badge = statusStyles[status as keyof typeof statusStyles] || statusStyles.open;
            return (
              <AppCard
                key={`${ticket.id}-${index}`}
                onPress={() => void loadDetail(ticket)}
                style={styles.ticketCard}
                testID={`support-ticket-${ticket.id}`}
              >
                <View style={styles.ticketTop}>
                  <AppText variant="bodyStrong" style={styles.flex} numberOfLines={1}>{ticket.subject}</AppText>
                  <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                    <AppText variant="caption" style={{ color: badge.color }}>{statusLabel(status)}</AppText>
                  </View>
                </View>
                <AppText tone="secondary" numberOfLines={2} style={[styles.ticketMessage, { textAlign }]}>{ticket.message}</AppText>
                <View style={styles.ticketFooter}>
                  <AppText variant="caption" tone="muted">{formatDate(ticket.createdAt)}</AppText>
                  <Icon name="chevron-right" size={18} color={theme.colors.textMuted} />
                </View>
              </AppCard>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  pressed: {
    opacity: 0.82,
    transform: [{ scale: redesign.visual.pressedScale }],
  },
  newButton: {
    width: redesign.control.iconButtonSize,
    height: redesign.control.iconButtonSize,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  list: {
    paddingHorizontal: redesign.layout.horizontalPadding,
    paddingTop: redesign.layout.fieldGap,
    gap: redesign.layout.cardGap,
  },
  ticketCard: {
    gap: 8,
    borderRadius: radius.md,
  },
  ticketTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  ticketMessage: { lineHeight: 20 },
  ticketFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: redesign.control.compactHeight - 12,
  },
  statusBadge: {
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  detailContent: {
    paddingHorizontal: redesign.layout.horizontalPadding,
    paddingTop: redesign.layout.fieldGap,
    gap: redesign.layout.cardGap,
  },
  messageHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginBottom: 8,
  },
  avatar: {
    width: redesign.control.compactHeight,
    height: redesign.control.compactHeight,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  messageBody: { lineHeight: 21 },
  centerBlock: {
    alignItems: "center",
    gap: 10,
    paddingVertical: redesign.layout.sectionGap,
  },
  emptyInline: {
    alignItems: "center",
    gap: 8,
    paddingVertical: 12,
  },
  errorRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  fullCenter: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: redesign.layout.cardGap,
    paddingHorizontal: 28,
  },
  largeIcon: {
    width: 72,
    height: 72,
    borderRadius: radius.xl,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  centerCopy: {
    maxWidth: 520,
    lineHeight: 22,
  },
  actionWidth: {
    maxWidth: 420,
    minHeight: redesign.control.standardHeight,
    marginTop: 6,
  },
  compactError: {
    borderRadius: radius.md,
    padding: 12,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 9,
    borderWidth: redesign.visual.cardBorderWidth,
  },
});
