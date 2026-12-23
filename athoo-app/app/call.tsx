import { Icon } from "@/components/ui/Icon";
import { useCall } from "@/context/CallContext";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import { redesign } from "@/design/redesign";
import type { AthooTheme } from "@/design/theme";
import { PrivateImage } from "@/services/storage";
import { router } from "expo-router";
import React, { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

function formatDuration(seconds: number) {
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}

export default function CallScreen() {
  const { theme } = useTheme();
  const { translate: tr, writingDirection } = useLang();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { activeCall, callDuration, endCall, isMuted, remoteMuted, setMuted, isSpeaker, setSpeaker, mediaState, transportLabel, transportDetails, callAction } = useCall();
  const [showDetails, setShowDetails] = useState(false);
  const insets = useSafeAreaInsets();
  const topPadding = Platform.OS === "web" ? 67 : insets.top;
  const bottomPadding = Platform.OS === "web" ? 34 : insets.bottom;

  useEffect(() => {
    if (activeCall) return;
    if (router.canGoBack()) router.back();
    else router.replace("/");
  }, [activeCall]);

  if (!activeCall) return null;

  const preparing = callAction === "starting";
  const connecting = activeCall.state === "outgoing";
  const ending = callAction === "ending";
  const controlsLocked = preparing || ending;
  const mediaFailed = mediaState === "failed";
  const mediaReady = mediaState === "webrtc";
  const status = preparing ? tr("Preparing call") : connecting ? tr("Calling") : activeCall.state === "active" ? formatDuration(callDuration) : tr("Connecting");
  const statusColor = mediaFailed ? theme.colors.danger : mediaReady ? theme.colors.success : theme.colors.textSecondary;
  const transportStatus = preparing ? tr("Preparing secure audio") : connecting ? tr("Waiting for answer") : mediaState === "connecting" ? tr("Connecting secure audio") : tr(transportLabel);
  const connectionDetails = [
    transportDetails?.candidateType?.toUpperCase(),
    transportDetails?.protocol?.toUpperCase(),
    transportDetails?.roundTripMs !== undefined ? `${transportDetails.roundTripMs} ms RTT` : null,
  ].filter(Boolean).join(" · ");
  const controls = [
    { key: "microphone", label: isMuted ? tr("Unmute") : tr("Mute"), icon: isMuted ? "mic-off" : "mic", selected: isMuted, onPress: () => setMuted(!isMuted) },
    { key: "speaker", label: tr("Speaker"), icon: isSpeaker ? "volume-2" : "volume-1", selected: isSpeaker, onPress: () => void setSpeaker(!isSpeaker) },
  ];

  return (
    <View style={[styles.container, { paddingTop: topPadding }]}>
      <View style={styles.header}>
        <Pressable
          disabled={!router.canGoBack()}
          style={({ pressed }) => [styles.headerButton, pressed && styles.pressed]}
          onPress={() => router.back()}
          accessibilityRole="button"
          accessibilityLabel={tr("Minimise call")}
        >
          <Icon name="chevron-down" size={20} color={theme.colors.primary} />
        </Pressable>
        <Text style={[styles.headerLabel, { writingDirection }]}>{tr("Voice call")}</Text>
        <View style={styles.headerSpacer} />
      </View>

      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPadding + 16 }]} keyboardShouldPersistTaps="handled">
        <View style={styles.callerSection}>
          <PrivateImage
            objectPath={activeCall.profileImage}
            style={styles.avatar}
            accessibilityLabel={tr("Caller profile photo")}
            fallback={
              <View style={[styles.avatar, styles.avatarFallback]}>
                <Text style={styles.avatarText}>{activeCall.callerInitials}</Text>
              </View>
            }
          />
          <Text style={[styles.callerName, { writingDirection }]}>{activeCall.callerName}</Text>
          {activeCall.service ? <Text style={styles.secondaryText}>{tr(activeCall.service)}</Text> : null}
          <Text style={styles.status} accessibilityLiveRegion={connecting || preparing ? "polite" : "none"}>{status}</Text>
          <View style={styles.connectionRow}>
            <Icon name={mediaFailed ? "alert-circle" : mediaReady ? "shield-check" : "radio"} size={15} color={statusColor} />
            <Text style={[styles.connectionText, { color: statusColor, writingDirection }]}>{transportStatus}</Text>
          </View>
          <Text style={styles.secondaryText}>{tr("Your phone number stays private")}</Text>
          {remoteMuted ? <Text style={styles.secondaryText} accessibilityLiveRegion="polite">{tr("The other person muted their microphone")}</Text> : null}
          {connectionDetails ? (
            <View style={styles.details}>
              <Pressable accessibilityRole="button" accessibilityState={{ expanded: showDetails }} onPress={() => setShowDetails((visible) => !visible)} style={styles.detailsButton}>
                <Text style={styles.detailsLabel}>{tr("Connection details")}</Text>
                <Icon name={showDetails ? "chevron-up" : "chevron-down"} size={15} color={theme.colors.primary} />
              </Pressable>
              {showDetails ? <Text style={styles.secondaryText}>{connectionDetails}</Text> : null}
            </View>
          ) : null}
        </View>

        <View style={styles.controls}>
          <View style={styles.controlsRow}>
            {controls.map(({ key, label, icon, selected, onPress }) => (
              <Pressable
                key={key}
                disabled={controlsLocked}
                onPress={onPress}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: controlsLocked }}
                style={({ pressed }) => [styles.controlButton, selected && styles.selected, controlsLocked && styles.disabled, pressed && styles.pressed]}
              >
                <Icon name={icon} size={20} color={selected ? theme.colors.primary : theme.colors.textSecondary} />
                <Text style={[styles.controlText, selected && styles.selectedText, { writingDirection }]}>{label}</Text>
              </Pressable>
            ))}
          </View>
          <Pressable
            disabled={controlsLocked}
            onPress={() => void endCall()}
            accessibilityRole="button"
            accessibilityLabel={tr("End call")}
            accessibilityState={{ busy: ending, disabled: controlsLocked }}
            style={({ pressed }) => [styles.endButton, controlsLocked && styles.disabled, pressed && styles.pressed]}
          >
            {ending ? <ActivityIndicator size="small" color={theme.colors.white} /> : <Icon name="phone-off" size={20} color={theme.colors.white} />}
            <Text style={styles.endText}>{ending ? tr("Ending call") : tr("End call")}</Text>
          </Pressable>
        </View>
      </ScrollView>
    </View>
  );
}

function createStyles(theme: AthooTheme) {
  const typography = theme.typography;
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.colors.background },
    header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 8, backgroundColor: theme.colors.surface, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.border },
    headerButton: { width: redesign.control.iconButtonSize, height: redesign.control.iconButtonSize, borderRadius: theme.radius.md, backgroundColor: theme.colors.surfaceAlt, alignItems: "center", justifyContent: "center" },
    headerSpacer: { width: redesign.control.iconButtonSize },
    headerLabel: { ...typography.bodyStrong, flex: 1, minWidth: 0, color: theme.colors.text, textAlign: "center", paddingHorizontal: 8 },
    content: { flexGrow: 1, width: "100%", maxWidth: 440, alignSelf: "center", paddingHorizontal: 16, paddingTop: 24, gap: 24 },
    callerSection: { flexGrow: 1, justifyContent: "center", alignItems: "center", gap: 8 },
    avatar: { width: 80, height: 80, borderRadius: 40, backgroundColor: theme.colors.surfaceAlt },
    avatarFallback: { alignItems: "center", justifyContent: "center" },
    avatarText: { ...typography.h2, color: theme.colors.primary },
    callerName: { ...typography.h2, color: theme.colors.text, textAlign: "center", width: "100%" },
    secondaryText: { ...typography.body, color: theme.colors.textSecondary, textAlign: "center", maxWidth: "100%" },
    status: { ...typography.h3, color: theme.colors.text, textAlign: "center", fontVariant: ["tabular-nums"], marginTop: 6 },
    connectionRow: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, maxWidth: "100%" },
    connectionText: { ...typography.label, flexShrink: 1, textAlign: "center" },
    details: { alignItems: "center", maxWidth: "100%" },
    detailsButton: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 8, minHeight: redesign.control.compactHeight },
    detailsLabel: { ...typography.label, color: theme.colors.primary, flexShrink: 1, textAlign: "center" },
    controls: { gap: 12 },
    controlsRow: { flexDirection: "row", gap: 8 },
    controlButton: { flex: 1, minWidth: 0, minHeight: redesign.control.standardHeight, padding: 10, alignItems: "center", justifyContent: "center", gap: 6, borderRadius: theme.radius.md, backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: theme.colors.border },
    controlText: { ...typography.label, color: theme.colors.text, textAlign: "center", flexShrink: 1 },
    selected: { backgroundColor: theme.colors.infoSoft, borderColor: theme.colors.primary },
    selectedText: { color: theme.colors.primary },
    endButton: { minHeight: redesign.control.standardHeight, padding: 10, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, borderRadius: theme.radius.md, backgroundColor: theme.colors.danger },
    endText: { ...typography.label, color: theme.colors.white, textAlign: "center", flexShrink: 1 },
    disabled: { opacity: redesign.visual.disabledOpacity },
    pressed: { opacity: 0.8 },
  });
}
