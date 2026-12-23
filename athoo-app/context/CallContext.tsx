import { appLogger } from "@/lib/logger";
import { apiErrorToMessage } from "@/lib/apiError";
import { router, usePathname } from "expo-router";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, AppStateStatus, Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Audio } from "expo-av";
import * as FileSystem from "expo-file-system/legacy";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { redesign } from "@/design/redesign";
import { useLang } from "./LanguageContext";
import { PrivateImage } from "@/services/storage";
import { brandConfig } from "@/config/brand";
import { soundService } from "@/services/SoundService";
import { api, realtime } from "@/services/api";
import { useAuth } from "./AuthContext";
import { useTheme } from "./ThemeContext";
import { useToast } from "./ToastContext";
import type { AthooTheme } from "@/design/theme";
import { useNavigationGuard } from "@/hooks/useNavigationGuard";

// ─── WebRTC dynamic import (native dev build only) ───────────────────────────
let WebRTCAvailable = false;
let _RTCPeerConnection: any = null;
let _RTCSessionDescription: any = null;
let _RTCIceCandidate: any = null;

try {
  const w = require("react-native-webrtc");
  _RTCPeerConnection = w.RTCPeerConnection;
  _RTCSessionDescription = w.RTCSessionDescription;
  _RTCIceCandidate = w.RTCIceCandidate;
  WebRTCAvailable = true;
} catch {
  appLogger.debug("calls", "[CallContext] react-native-webrtc unavailable – using authenticated audio fallback");
}


// ─── Voice chunk recording options ──────────────────────────────────────────
// Android → AAC_ADTS (.aac); iOS → MPEG-4 AAC (.m4a). Compressed chunks reduce
// upload time and memory pressure compared with raw WAV fallback audio.
const CHUNK_EXT = Platform.OS === "android" ? ".aac" : ".m4a";

const CHUNK_OPTIONS = {
  android: {
    extension: ".aac",
    outputFormat: Audio.AndroidOutputFormat.AAC_ADTS,
    audioEncoder: Audio.AndroidAudioEncoder.AAC,
    sampleRate: 16000,
    numberOfChannels: 1,
    bitRate: 32000,
  },
  ios: {
    extension: ".m4a",
    outputFormat: Audio.IOSOutputFormat.MPEG4AAC,
    audioQuality: Audio.IOSAudioQuality.MEDIUM,
    sampleRate: 16000,
    numberOfChannels: 1,
    bitRate: 32000,
  },
  web: {},
};

// The backend owns fallback-audio tuning so deployments can adjust it without
// rebuilding the mobile app. These limits are only safe client-side guards.
const DEFAULT_FALLBACK_CHUNK_MS = 800;
const DEFAULT_FALLBACK_ACTIVATION_MS = 8_000;
const MIN_FALLBACK_CHUNK_MS = 400;
const MAX_FALLBACK_CHUNK_MS = 2_000;
const MIN_RTC_MEDIA_WATCHDOG_MS = 7_000;
const RTC_MEDIA_WATCHDOG_RETRY_MS = 2_500;
const MAX_RTC_MEDIA_WATCHDOG_ATTEMPTS = 3;

// WebRTC owns production voice processing. The native engine applies acoustic
// echo cancellation, noise suppression and automatic gain control. The HTTP
// chunk transport is emergency-only because it cannot provide comparable
// full-duplex acoustic processing.
const VOICE_MEDIA_CONSTRAINTS = {
  audio: {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
    sampleRate: 48_000,
  },
  video: false,
};

function normalizeFallbackChunkMs(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_FALLBACK_CHUNK_MS;
  return Math.min(MAX_FALLBACK_CHUNK_MS, Math.max(MIN_FALLBACK_CHUNK_MS, Math.round(parsed)));
}

function fallbackPollIntervalMs(chunkMs: number): number {
  return Math.min(500, Math.max(100, Math.floor(chunkMs / 3)));
}

function callStartedAtMs(value: unknown, fallback = Date.now()): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function peerConnectionState(pc: any): string {
  const connectionState = String(pc?.connectionState || "").toLowerCase();
  const iceState = String(pc?.iceConnectionState || "").toLowerCase();
  if (connectionState === "connected" || iceState === "connected" || iceState === "completed") return "connected";
  if (connectionState && connectionState !== "new") return connectionState;
  return iceState || connectionState || "new";
}

function peerIsConnected(pc: any): boolean {
  return peerConnectionState(pc) === "connected";
}

function selectedCandidateType(localCandidate: any, selectedPair: any): string {
  const explicit = String(
    localCandidate?.candidateType
      || localCandidate?.candidateTypeName
      || selectedPair?.localCandidateType
      || "",
  ).trim().toLowerCase();
  if (explicit) return explicit;
  const candidateLine = String(localCandidate?.candidate || localCandidate?.address || "");
  return candidateLine.match(/(?:^|\s)typ\s+(host|srflx|prflx|relay)(?:\s|$)/i)?.[1]?.toLowerCase() || "";
}

// Outgoing call timeout — auto-cancel if receiver doesn't answer within 35s.
// Matches the server-side 35s incoming call expiry so both sides agree.
const OUTGOING_CALL_TIMEOUT_MS = 35_000;

// Incoming call poll is paused when app is backgrounded to save battery.
// It resumes immediately when the app comes back to the foreground.
// During a live call we keep polling even in background so hangup is detected.

// ─── Types ────────────────────────────────────────────────────────────────────
export type CallState = "idle" | "incoming" | "outgoing" | "active" | "ended";
export type CallMediaState = "idle" | "connecting" | "webrtc" | "fallback" | "failed";
export type CallActionState = "idle" | "starting" | "accepting" | "rejecting" | "ending";

export interface CallTransportDetails {
  candidateType?: string;
  protocol?: string;
  relayVerified: boolean;
  roundTripMs?: number;
}

export interface ActiveCall {
  callId: string;
  callerId: string;
  callerName: string;
  callerInitials: string;
  callerColor?: string;
  profileImage?: string | null;
  service?: string;
  direction: "incoming" | "outgoing";
  state: CallState;
  startedAt?: number;
  offer?: string;
  ringingExpiresAt?: number;
}

interface CallContextType {
  activeCall: ActiveCall | null;
  callDuration: number;
  isMuted: boolean;
  remoteMuted: boolean;
  isSpeaker: boolean;
  mediaState: CallMediaState;
  transportLabel: string;
  transportDetails: CallTransportDetails | null;
  callAction: CallActionState;
  setMuted: (v: boolean) => void;
  setSpeaker: (v: boolean) => Promise<void>;
  startOutgoingCall: (receiverId: string, receiverName: string, service?: string, receiverColor?: string, receiverProfileImage?: string | null) => Promise<void>;
  simulateIncomingCall: (callerName: string, service?: string) => void;
  acceptCall: () => Promise<void>;
  rejectCall: () => Promise<void>;
  endCall: () => Promise<void>;
}

const CallContext = createContext<CallContextType | null>(null);

export function useCall() {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error("useCall outside CallProvider");
  return ctx;
}

// ─── Incoming Call Overlay ────────────────────────────────────────────────────
function IncomingCallOverlay({ call, action, onAccept, onReject }: {
  call: ActiveCall;
  action: CallActionState;
  onAccept: () => void;
  onReject: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const { theme } = useTheme();
  const { t, translate: tr, textAlign, writingDirection } = useLang();
  const styles = useMemo(() => createCallStyles(theme), [theme]);
  const actionBusy = action !== "idle";

  return (
    <View style={[styles.incomingOverlay, { top: insets.top + 8 }]}>
      <ScrollView
        style={{ maxHeight: Math.max(0, height - insets.top - insets.bottom - 16) }}
        contentContainerStyle={styles.incomingContent}
      >
        <Text style={[styles.incomingLabel, { textAlign, writingDirection }]} accessibilityLiveRegion="polite">{tr("Incoming call")}</Text>
        <View style={styles.callerSection}>
          <PrivateImage
            objectPath={call.profileImage}
            style={styles.callerAvatar}
            fallback={
              <View style={[styles.callerAvatar, styles.avatarFallback]}>
                <Text style={styles.callerAvatarText}>{call.callerInitials}</Text>
              </View>
            }
          />
          <View style={styles.callerCopy}>
            <Text style={[styles.callerName, { textAlign, writingDirection }]}>{call.callerName}</Text>
            {call.service ? <Text style={[styles.callerService, { textAlign, writingDirection }]}>{tr(call.service)}</Text> : null}
          </View>
        </View>
        <View style={styles.callActions}>
          <Button title={t.declineJob} variant="outline" style={styles.declineButton} onPress={onReject} disabled={actionBusy} loading={action === "rejecting"} />
          <Button title={t.accept} style={styles.acceptButton} onPress={onAccept} disabled={actionBusy} loading={action === "accepting"} />
        </View>
      </ScrollView>
    </View>
  );
}

// ─── Active Call Banner ───────────────────────────────────────────────────────
function ActiveCallBanner({ call, duration, action, onEnd }: {
  call: ActiveCall;
  duration: number;
  action: CallActionState;
  onEnd: () => void;
}) {
  const { theme } = useTheme();
  const { translate: tr, textAlign, writingDirection } = useLang();
  const styles = useMemo(() => createCallStyles(theme), [theme]);
  const outgoing = call.state === "outgoing";
  const actionBusy = action !== "idle";
  const elapsed = `${Math.floor(duration / 60).toString().padStart(2, "0")}:${(duration % 60).toString().padStart(2, "0")}`;
  const insets = useSafeAreaInsets();

  return (
    <View style={[styles.activeBanner, { top: Platform.OS === "web" ? 67 : insets.top + 8 }]}>
      <Pressable
        style={styles.activeCaller}
        onPress={() => router.navigate("/call")}
        accessibilityRole="button"
        accessibilityLabel={tr("Return to call")}
      >
        <PrivateImage
          objectPath={call.profileImage}
          style={styles.activeAvatar}
          fallback={
            <View style={[styles.activeAvatar, styles.avatarFallback]}>
              <Text style={styles.activeAvatarText}>{call.callerInitials}</Text>
            </View>
          }
        />
        <View style={styles.callerCopy}>
          <Text style={[styles.activeName, { textAlign, writingDirection }]} numberOfLines={2}>{call.callerName}</Text>
          <Text style={[styles.callerService, { textAlign, writingDirection }]}>
            {outgoing ? tr("Calling") : elapsed}
          </Text>
        </View>
      </Pressable>
      <Pressable
        style={[styles.endBannerBtn, actionBusy && styles.actionButtonDisabled]}
        onPress={onEnd}
        disabled={actionBusy}
        accessibilityRole="button"
        accessibilityLabel={tr("End call")}
        accessibilityState={{ disabled: actionBusy, busy: action === "ending" }}
      >
        {actionBusy ? <ActivityIndicator size="small" color={theme.colors.danger} /> : <Icon name="phone-off" size={19} color={theme.colors.danger} />}
      </Pressable>
    </View>
  );
}

// ─── Provider ─────────────────────────────────────────────────────────────────
export function CallProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const { showInfo } = useToast();
  const { translate: tr } = useLang();
  const pathname = usePathname();
  const { push: guardedPush, replace: guardedReplace } = useNavigationGuard();
  const iceConfigurationRef = useRef<{
    iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }>;
    iceTransportPolicy: "all" | "relay";
  }>({ iceServers: [], iceTransportPolicy: "all" });
  const rtcProductionReadyRef = useRef(false);
  const iceConfigurationExpiresAtRef = useRef(0);
  const iceConfigurationRequestRef = useRef<Promise<boolean> | null>(null);
  const iceRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackChunkMsRef = useRef(DEFAULT_FALLBACK_CHUNK_MS);
  const fallbackActivationMsRef = useRef(DEFAULT_FALLBACK_ACTIVATION_MS);
  const [activeCall, setActiveCallState] = useState<ActiveCall | null>(null);
  const [callDuration, setCallDuration] = useState(0);
  const [isMuted, setMutedState] = useState(false);
  const [remoteMuted, setRemoteMutedState] = useState(false);
  const [isSpeaker, setIsSpeaker] = useState(false);
  const [mediaState, setMediaState] = useState<CallMediaState>("idle");
  const [transportLabel, setTransportLabel] = useState("Checking secure audio");
  const [transportDetails, setTransportDetails] = useState<CallTransportDetails | null>(null);
  const [callAction, setCallAction] = useState<CallActionState>("idle");
  const configuredCallProviderRef = useRef("unknown");
  const remoteAnswerAppliedRef = useRef(false);
  const mediaFailureAlertedRef = useRef(false);

  // Wrap setMuted so it always updates both the ref (used in recording loop) and state.
  const setMuted = useCallback((v: boolean) => {
    mutedRef.current = v;
    setMutedState(v);
    try {
      localStreamRef.current?.getAudioTracks?.().forEach((track: any) => {
        track.enabled = !v;
      });
    } catch (error) {
      appLogger.warn("calls", "[CallContext] unable to update microphone track", error);
    }
    // Signal the counterpart so their UI can show our mute state. This must
    // never mutate the remote peer's own microphone — only our local track
    // above is touched. The remote indicator is handled separately.
    const callId = activeCallIdRef.current;
    if (callId) {
      api.setCallMute(callId, v).catch((error) => {
        appLogger.warn("calls", "[CallContext] unable to signal mute state", error);
      });
    }
  }, []);

  // Toggle loudspeaker routing via Audio.setAudioModeAsync.
  // On Android, playThroughEarpieceAndroid=false routes to loudspeaker.
  // On iOS, the same is achieved by setting the output to the default speaker.
  const setSpeaker = useCallback(async (on: boolean) => {
    setIsSpeaker(on);
    try {
      await soundService.setCallSpeakerMode(on);
    } catch (e) {
      appLogger.warn("calls", "[CallContext] setSpeaker error:", e);
    }
  }, []);

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const incomingPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const outgoingStatusPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const outgoingStatusPollInFlightRef = useRef(false);
  const candidatePollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const candidatePollInFlightRef = useRef(false);
  // Watches the live call status while active — detects remote hangup on both sides.
  const activeCallWatcherRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const activeCallWatcherInFlightRef = useRef(false);
  // Auto-cancel outgoing call if unanswered after OUTGOING_CALL_TIMEOUT_MS.
  const outgoingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeCallRef = useRef<ActiveCall | null>(null);
  const closedCallIdsRef = useRef<string[]>([]);
  const setActiveCall = useCallback((next: ActiveCall | null | ((previous: ActiveCall | null) => ActiveCall | null)) => {
    const call = typeof next === "function" ? next(activeCallRef.current) : next;
    activeCallRef.current = call;
    setActiveCallState(call);
  }, []);
  const mutedRef = useRef(false);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const callActionRef = useRef<CallActionState>("idle");

  const beginCallAction = useCallback((action: Exclude<CallActionState, "idle">): boolean => {
    if (callActionRef.current !== "idle") return false;
    callActionRef.current = action;
    setCallAction(action);
    return true;
  }, []);

  const finishCallAction = useCallback((action: Exclude<CallActionState, "idle">) => {
    if (callActionRef.current !== action) return;
    callActionRef.current = "idle";
    setCallAction("idle");
  }, []);

  const resetCallUiState = useCallback(() => {
    mutedRef.current = false;
    setMutedState(false);
    setRemoteMutedState(false);
    setIsSpeaker(false);
  }, []);

  // WebRTC refs
  const pcRef = useRef<any>(null);
  const localStreamRef = useRef<any>(null);
  const remoteStreamRef = useRef<any>(null);
  const rtcConnectedRef = useRef(false);
  const remoteTrackReceivedRef = useRef(false);
  const inboundAudioBytesRef = useRef(0);
  const inboundAudioPacketsRef = useRef(0);
  const rtcFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rtcMediaWatchdogAttemptRef = useRef(0);
  const rtcDisconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const signalingCallIdRef = useRef<string | null>(null);
  const pendingLocalCandidatesRef = useRef<any[]>([]);
  const pendingRemoteCandidatesRef = useRef<any[]>([]);
  const appliedRemoteCandidateKeysRef = useRef(new Set<string>());
  const localCandidateUploadChainRef = useRef<Promise<void>>(Promise.resolve());
  const transportStatsTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const transportStatsInFlightRef = useRef(false);
  const appliedCalleeCandRef = useRef(0);
  const appliedCallerCandRef = useRef(0);

  // HTTP audio streaming refs
  const recordingRef = useRef<Audio.Recording | null>(null);
  const isStreamingRef = useRef(false);
  const playQueueRef = useRef<{ data: string; ext: string }[]>([]);
  const isPlayingRef = useRef(false);
  const nextFetchIndexRef = useRef(0);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeCallIdRef = useRef<string | null>(null);
  const recordingRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activePlaybackSoundRef = useRef<Audio.Sound | null>(null);
  const activePlaybackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activePlaybackUriRef = useRef<string | null>(null);

  const dismissCall = useCallback((callId: string) => {
    // A terminal event can arrive before the incoming event or while a poll is in flight.
    const recent = closedCallIdsRef.current.filter((id) => id !== callId);
    closedCallIdsRef.current = [...recent.slice(-15), callId];
    if (activeCallRef.current?.callId !== callId) return false;

    setActiveCall(null);
    for (const timer of [outgoingStatusPollRef, candidatePollRef, activeCallWatcherRef]) {
      if (timer.current) clearInterval(timer.current);
      timer.current = null;
    }
    if (outgoingTimeoutRef.current) clearTimeout(outgoingTimeoutRef.current);
    outgoingTimeoutRef.current = null;
    void soundService.stopRingtone().catch(() => undefined);
    closePeerConnection();
    stopVoiceStreaming();
    resetCallUiState();
    setCallDuration(0);
    setMediaState("idle");
    mediaFailureAlertedRef.current = false;
    return true;
  }, [resetCallUiState, setActiveCall]);

  useEffect(() => {
    mutedRef.current = isMuted;
  }, [isMuted]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      [timerRef, incomingPollRef, outgoingStatusPollRef, candidatePollRef, activeCallWatcherRef, transportStatsTimerRef].forEach((r) => {
        if (r.current) clearInterval(r.current);
      });
      if (outgoingTimeoutRef.current) clearTimeout(outgoingTimeoutRef.current);
      if (rtcFallbackTimerRef.current) clearTimeout(rtcFallbackTimerRef.current);
      if (rtcDisconnectTimerRef.current) clearTimeout(rtcDisconnectTimerRef.current);
      if (iceRefreshTimerRef.current) clearTimeout(iceRefreshTimerRef.current);
      soundService.stopRingtone();
      closePeerConnection();
      stopVoiceStreaming();
    };
  }, []);

  // Ringtone + call timer management
  useEffect(() => {
    const state = activeCall?.state;
    appLogger.debug("calls", "[CallContext] state changed →", state, "callId:", activeCall?.callId);
    if (state === "incoming" && appStateRef.current === "active") {
      soundService.startRingtone("incoming").catch(() => {});
    } else if (state === "outgoing" && appStateRef.current === "active") {
      soundService.startRingtone("outgoing").catch(() => {});
    } else {
      soundService.stopRingtone().catch(() => {});
    }
    if (state === "active") {
      // This effect can rerun when the authoritative server startedAt arrives.
      // Always replace existing timers so both devices share one synchronized
      // duration clock and one remote-hangup watcher.
      if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
      if (activeCallWatcherRef.current) { clearInterval(activeCallWatcherRef.current); activeCallWatcherRef.current = null; }

      const updateDuration = () => {
        const startedAt = activeCallRef.current?.startedAt ?? Date.now();
        setCallDuration(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
      };
      updateDuration();
      timerRef.current = setInterval(updateDuration, 1000);
      const callId = activeCall?.callId;
      appLogger.debug("calls", "[CallContext] Call active, preparing secure media for:", callId);
      if (callId) {
        // WebRTC owns the microphone and native acoustic processing whenever
        // production TURN is available. The HTTP transport is reserved only
        // for deployments where TURN is genuinely unavailable. Never replace
        // a configured Cloudflare call with delayed chunked audio.
        if (canUseWebRtc() && pcRef.current) {
          setMediaState("connecting");
          scheduleRtcMediaWatchdog(callId, fallbackActivationMsRef.current);
        } else if (!rtcProductionReadyRef.current) {
          setMediaState("fallback");
          setTransportLabel("Emergency fallback audio");
          startVoiceStreaming(callId);
        } else {
          setMediaState("failed");
          setTransportLabel("Secure audio could not start");
          if (!mediaFailureAlertedRef.current) {
            mediaFailureAlertedRef.current = true;
            Alert.alert(
              "Audio Connection Issue",
              "Cloudflare TURN is configured, but the secure audio session could not start. End the call and try again.",
            );
          }
        }
      }

      // Realtime is primary for hangup. This bounded, non-overlapping poll is
      // recovery for sleeping sockets and slow mobile-network transitions.
      if (callId) {
        activeCallWatcherInFlightRef.current = false;
        activeCallWatcherRef.current = setInterval(async () => {
          if (activeCallWatcherInFlightRef.current) return;
          activeCallWatcherInFlightRef.current = true;
          try {
            const res = await api.getCallStatus(callId);
            if (activeCallRef.current?.callId !== callId) return;
            const status = (res.call as any)?.status;
            if (status === "ended" || status === "rejected") {
              dismissCall(callId);
            }
          } catch {
            // Realtime remains authoritative; a recovery poll failure is non-fatal.
          } finally {
            activeCallWatcherInFlightRef.current = false;
          }
        }, 2_000);
      }
    } else {
      if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
      if (activeCallWatcherRef.current) { clearInterval(activeCallWatcherRef.current); activeCallWatcherRef.current = null; }
      if (state !== "incoming" && state !== "outgoing") {
        stopVoiceStreaming();
        setMediaState("idle");
      }
    }
  }, [activeCall?.state, activeCall?.startedAt, dismissCall]);

  async function hasInboundAudioMedia(pc: any): Promise<boolean> {
    try {
      const stats = await pc?.getStats?.();
      let bytesReceived = 0;
      let packetsReceived = 0;
      const inspect = (report: any) => {
        if (!report || report.type !== "inbound-rtp") return;
        const mediaKind = String(report.kind || report.mediaType || "").toLowerCase();
        if (mediaKind && mediaKind !== "audio") return;
        bytesReceived += Math.max(0, Number(report.bytesReceived || 0));
        packetsReceived += Math.max(0, Number(report.packetsReceived || 0));
      };
      if (typeof stats?.forEach === "function") stats.forEach(inspect);
      else if (Array.isArray(stats)) stats.forEach(inspect);
      else if (stats && typeof stats === "object") Object.values(stats).forEach(inspect);

      inboundAudioBytesRef.current = Math.max(inboundAudioBytesRef.current, bytesReceived);
      inboundAudioPacketsRef.current = Math.max(inboundAudioPacketsRef.current, packetsReceived);
      return bytesReceived > 0 || packetsReceived > 0;
    } catch (error) {
      appLogger.debug("calls", "[CallContext] unable to read inbound audio stats", error);
      return false;
    }
  }

  function scheduleRtcMediaWatchdog(callId: string, delayMs: number) {
    if (rtcFallbackTimerRef.current) clearTimeout(rtcFallbackTimerRef.current);
    rtcFallbackTimerRef.current = setTimeout(() => {
      rtcFallbackTimerRef.current = null;
      void (async () => {
        if (activeCallRef.current?.state !== "active" || activeCallRef.current.callId !== callId) return;
        const pc = pcRef.current;
        const inboundAudioUsable = Boolean(pc) && await hasInboundAudioMedia(pc);
        const connectionState = peerConnectionState(pc);
        const iceState = String(pc?.iceConnectionState || "new");
        // A user may stay silent for the first seconds of a call and Opus may
        // send no measurable payload. A connected peer plus a received remote
        // audio track is therefore a valid secure-media state; inbound RTP
        // counters remain an additional confirmation, not a fallback trigger.
        const secureMediaReady = inboundAudioUsable || (
          peerIsConnected(pc) && remoteTrackReceivedRef.current
        );
        if (secureMediaReady) {
          rtcConnectedRef.current = true;
          if (isStreamingRef.current) stopVoiceStreaming();
          setMediaState("webrtc");
          setTransportLabel("Secure audio connected · verifying relay");
          startTransportStats(pc);
          appLogger.info("calls", "[CallContext] secure WebRTC audio established", {
            provider: configuredCallProviderRef.current,
            transportPolicy: iceConfigurationRef.current.iceTransportPolicy,
            connectionState,
            iceState,
            remoteTrackReceived: remoteTrackReceivedRef.current,
            inboundPacketsConfirmed: inboundAudioUsable,
            bytesReceived: inboundAudioBytesRef.current,
            packetsReceived: inboundAudioPacketsRef.current,
          });
          return;
        }

        const attempt = rtcMediaWatchdogAttemptRef.current + 1;
        rtcMediaWatchdogAttemptRef.current = attempt;

        if (pc && attempt < MAX_RTC_MEDIA_WATCHDOG_ATTEMPTS) {
          setMediaState("connecting");
          setTransportLabel(
            configuredCallProviderRef.current === "cloudflare-turn"
              ? "Connecting Cloudflare TURN…"
              : "Connecting secure audio…",
          );
          appLogger.warn("calls", "[CallContext] WebRTC audio is not flowing yet; keeping the secure relay alive", {
            provider: configuredCallProviderRef.current,
            connectionState,
            iceState,
            remoteTrackReceived: remoteTrackReceivedRef.current,
            attempt,
          });
          scheduleRtcMediaWatchdog(callId, RTC_MEDIA_WATCHDOG_RETRY_MS);
          return;
        }

        // Do not switch a TURN-capable call to the chunked HTTP transport. That
        // transport cannot provide native full-duplex echo cancellation and was
        // the source of delayed, chopped and self-echoing audio on real devices.
        if (rtcProductionReadyRef.current) {
          setMediaState("failed");
          setTransportLabel("Secure audio needs reconnection");
          appLogger.error("calls", "[CallContext] production WebRTC did not establish usable inbound audio", {
            provider: configuredCallProviderRef.current,
            connectionState,
            iceState,
            remoteTrackReceived: remoteTrackReceivedRef.current,
            bytesReceived: inboundAudioBytesRef.current,
            packetsReceived: inboundAudioPacketsRef.current,
          });
          if (!mediaFailureAlertedRef.current) {
            mediaFailureAlertedRef.current = true;
            Alert.alert(
              "Audio Connection Issue",
              "The secure audio relay did not connect correctly. End the call and try again after switching between Wi-Fi and mobile data.",
            );
          }
          return;
        }

        appLogger.warn("calls", "[CallContext] TURN is unavailable; activating authenticated emergency audio fallback", {
          connectionState,
          iceState,
        });
        if (activeCallRef.current?.state !== "active" || activeCallRef.current.callId !== callId) return;
        closePeerConnection();
        setMediaState("fallback");
        setTransportLabel("Emergency fallback audio");
        startVoiceStreaming(callId);
      })();
    }, Math.max(MIN_RTC_MEDIA_WATCHDOG_MS, delayMs));
  }

  function canUseWebRtc(): boolean {
    return Boolean(
      WebRTCAvailable &&
      rtcProductionReadyRef.current &&
      typeof _RTCPeerConnection === "function" &&
      iceConfigurationRef.current.iceServers.length > 0
    );
  }

  async function refreshCallConfiguration(force = false): Promise<boolean> {
    if (!user) return false;
    const now = Date.now();
    if (
      !force &&
      rtcProductionReadyRef.current &&
      iceConfigurationExpiresAtRef.current > now + 5 * 60_000
    ) {
      return true;
    }
    if (iceConfigurationRequestRef.current) return iceConfigurationRequestRef.current;

    const request = api.getCallConfig()
      .then((configuration) => {
        const iceServers = Array.isArray(configuration.iceServers)
          ? configuration.iceServers.filter((server) => {
              const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
              return urls.some((url) => typeof url === "string" && /^(stun|turn|turns):/i.test(url));
            })
          : [];
        rtcProductionReadyRef.current = Boolean(configuration.productionReady && iceServers.length > 0);
        configuredCallProviderRef.current = String(configuration.provider || "unknown");
        const iceTransportPolicy = configuration.iceTransportPolicy === "relay" ? "relay" : "all";
        iceConfigurationRef.current = rtcProductionReadyRef.current
          ? { iceServers, iceTransportPolicy }
          : { iceServers: [], iceTransportPolicy: "all" };
        fallbackChunkMsRef.current = normalizeFallbackChunkMs(configuration.audio?.fallbackChunkMs);
        fallbackActivationMsRef.current = Math.min(20_000, Math.max(
          MIN_RTC_MEDIA_WATCHDOG_MS,
          Number(configuration.audio?.fallbackActivationMs || DEFAULT_FALLBACK_ACTIVATION_MS),
        ));
        setTransportLabel(
          rtcProductionReadyRef.current
            ? configuredCallProviderRef.current === "cloudflare-turn"
              ? "Cloudflare TURN ready"
              : "Secure TURN ready"
            : "Emergency fallback available",
        );
        appLogger.info("calls", "[CallContext] call transport configuration loaded", {
          provider: configuredCallProviderRef.current,
          productionReady: rtcProductionReadyRef.current,
          credentialMode: configuration.credentialMode,
          iceTransportPolicy,
          iceServerCount: iceServers.length,
        });

        const parsedExpiry = configuration.expiresAt ? Date.parse(configuration.expiresAt) : Number.NaN;
        iceConfigurationExpiresAtRef.current = Number.isFinite(parsedExpiry)
          ? parsedExpiry
          : rtcProductionReadyRef.current
            ? now + 6 * 60 * 60_000
            : 0;

        if (iceRefreshTimerRef.current) clearTimeout(iceRefreshTimerRef.current);
        iceRefreshTimerRef.current = null;
        if (rtcProductionReadyRef.current && Number.isFinite(parsedExpiry)) {
          const refreshInMs = Math.max(60_000, parsedExpiry - Date.now() - 5 * 60_000);
          iceRefreshTimerRef.current = setTimeout(() => {
            void refreshCallConfiguration(true);
          }, refreshInMs);
        }

        if (rtcProductionReadyRef.current && pcRef.current?.setConfiguration) {
          try {
            pcRef.current.setConfiguration({ iceServers, iceTransportPolicy });
          } catch (error) {
            appLogger.warn("calls", "[CallContext] unable to refresh active ICE configuration", error);
          }
        }

        if (!rtcProductionReadyRef.current) {
          appLogger.warn("calls", "[CallContext] TURN is not production-ready; using authenticated audio fallback", configuration.warning);
        }
        return rtcProductionReadyRef.current;
      })
      .catch((error) => {
        appLogger.warn("calls", "[CallContext] Unable to load ICE configuration; using authenticated audio fallback", error);
        rtcProductionReadyRef.current = false;
        configuredCallProviderRef.current = "unavailable";
        setTransportLabel("Emergency fallback available");
        iceConfigurationRef.current = { iceServers: [], iceTransportPolicy: "all" };
        iceConfigurationExpiresAtRef.current = 0;
        fallbackChunkMsRef.current = DEFAULT_FALLBACK_CHUNK_MS;
        fallbackActivationMsRef.current = DEFAULT_FALLBACK_ACTIVATION_MS;
        return false;
      })
      .finally(() => {
        iceConfigurationRequestRef.current = null;
      });

    iceConfigurationRequestRef.current = request;
    return request;
  }

  useEffect(() => {
    if (!user) {
      rtcProductionReadyRef.current = false;
      configuredCallProviderRef.current = "unknown";
      setTransportLabel("Checking secure audio");
      iceConfigurationRef.current = { iceServers: [], iceTransportPolicy: "all" };
      iceConfigurationExpiresAtRef.current = 0;
      fallbackChunkMsRef.current = DEFAULT_FALLBACK_CHUNK_MS;
      if (iceRefreshTimerRef.current) clearTimeout(iceRefreshTimerRef.current);
      iceRefreshTimerRef.current = null;
      return;
    }

    void refreshCallConfiguration(true);
  }, [user?.id]);

  // ── WebRTC helpers ──────────────────────────────────────────────────────────
  function closePeerConnection() {
    try { localStreamRef.current?.getTracks().forEach((t: any) => t.stop()); } catch {}
    try { pcRef.current?.close(); } catch {}
    if (rtcFallbackTimerRef.current) { clearTimeout(rtcFallbackTimerRef.current); rtcFallbackTimerRef.current = null; }
    if (rtcDisconnectTimerRef.current) { clearTimeout(rtcDisconnectTimerRef.current); rtcDisconnectTimerRef.current = null; }
    localStreamRef.current = null;
    remoteStreamRef.current = null;
    pcRef.current = null;
    rtcConnectedRef.current = false;
    remoteTrackReceivedRef.current = false;
    inboundAudioBytesRef.current = 0;
    inboundAudioPacketsRef.current = 0;
    rtcMediaWatchdogAttemptRef.current = 0;
    remoteAnswerAppliedRef.current = false;
    signalingCallIdRef.current = null;
    pendingLocalCandidatesRef.current = [];
    pendingRemoteCandidatesRef.current = [];
    appliedRemoteCandidateKeysRef.current.clear();
    localCandidateUploadChainRef.current = Promise.resolve();
    candidatePollInFlightRef.current = false;
    transportStatsInFlightRef.current = false;
    if (transportStatsTimerRef.current) { clearInterval(transportStatsTimerRef.current); transportStatsTimerRef.current = null; }
    setTransportDetails(null);
    appliedCalleeCandRef.current = 0;
    appliedCallerCandRef.current = 0;
  }

  function candidateKey(candidate: any): string {
    return [
      String(candidate?.candidate || ""),
      String(candidate?.sdpMid ?? ""),
      String(candidate?.sdpMLineIndex ?? ""),
      String(candidate?.usernameFragment ?? ""),
    ].join("|");
  }

  function queueLocalCandidateUpload(callId: string, candidate: any, role: "caller" | "callee"): Promise<void> {
    const upload = async () => {
      try {
        await api.addIceCandidate(callId, candidate, role);
      } catch (error) {
        appLogger.warn("calls", "[CallContext] unable to upload ICE candidate", error);
      }
    };
    localCandidateUploadChainRef.current = localCandidateUploadChainRef.current.then(upload, upload);
    return localCandidateUploadChainRef.current;
  }

  async function flushPendingLocalCandidates(callId: string, role: "caller" | "callee") {
    signalingCallIdRef.current = callId;
    const queued = pendingLocalCandidatesRef.current.splice(0);
    for (const candidate of queued) queueLocalCandidateUpload(callId, candidate, role);
    await localCandidateUploadChainRef.current;
  }

  async function addRemoteIceCandidate(candidate: any): Promise<boolean> {
    if (!candidate) return false;
    const key = candidateKey(candidate);
    if (!key || appliedRemoteCandidateKeysRef.current.has(key)) return true;
    const pc = pcRef.current;
    if (!pc || !pc.remoteDescription?.type) {
      if (!pendingRemoteCandidatesRef.current.some((queued) => candidateKey(queued) === key)) {
        pendingRemoteCandidatesRef.current.push(candidate);
      }
      return false;
    }
    try {
      await pc.addIceCandidate(new _RTCIceCandidate(candidate));
      appliedRemoteCandidateKeysRef.current.add(key);
      return true;
    } catch (error) {
      appLogger.warn("calls", "[CallContext] unable to apply remote ICE candidate", error);
      return false;
    }
  }

  async function flushPendingRemoteCandidates(): Promise<void> {
    if (!pcRef.current?.remoteDescription?.type) return;
    const queued = pendingRemoteCandidatesRef.current.splice(0);
    for (const candidate of queued) await addRemoteIceCandidate(candidate);
  }

  function statReports(stats: any): any[] {
    const reports: any[] = [];
    if (typeof stats?.forEach === "function") stats.forEach((report: any) => reports.push(report));
    else if (Array.isArray(stats)) reports.push(...stats);
    else if (stats && typeof stats === "object") reports.push(...Object.values(stats));
    return reports;
  }

  async function inspectSelectedTransport(pc: any): Promise<void> {
    try {
      const reports = statReports(await pc?.getStats?.());
      const byId = new Map(reports.filter((report) => report?.id).map((report) => [report.id, report]));
      const transport = reports.find((report) => report?.type === "transport" && report.selectedCandidatePairId);
      const selectedPair = (transport?.selectedCandidatePairId ? byId.get(transport.selectedCandidatePairId) : null)
        || reports.find((report) => report?.type === "candidate-pair" && report.state === "succeeded" && (report.selected || report.nominated))
        || reports.find((report) => report?.type === "googCandidatePair" && String(report.googActiveConnection).toLowerCase() === "true");
      if (!selectedPair) return;
      const localCandidate = byId.get(selectedPair.localCandidateId);
      const candidateType = selectedCandidateType(localCandidate, selectedPair);
      const protocol = String(localCandidate?.protocol || selectedPair?.protocol || selectedPair?.localCandidateProtocol || "").toLowerCase();
      const currentRoundTripSeconds = Number(selectedPair.currentRoundTripTime);
      const legacyRoundTripMs = Number(selectedPair.googRtt || selectedPair.roundTripTimeMs);
      const roundTripMs = Number.isFinite(currentRoundTripSeconds) && currentRoundTripSeconds >= 0
        ? Math.round(currentRoundTripSeconds * 1000)
        : Number.isFinite(legacyRoundTripMs) && legacyRoundTripMs >= 0
          ? Math.round(legacyRoundTripMs)
          : undefined;
      const relayRequired = iceConfigurationRef.current.iceTransportPolicy === "relay";
      const relayVerified = candidateType === "relay";
      setTransportDetails({
        candidateType: candidateType || undefined,
        protocol: protocol || undefined,
        relayVerified,
        roundTripMs,
      });
      if (relayRequired && candidateType && !relayVerified) {
        setMediaState("failed");
        setTransportLabel("Secure relay verification failed");
        appLogger.error("calls", "[CallContext] non-relay candidate selected despite relay-only policy", { candidateType, protocol });
        return;
      }
      if (relayVerified) {
        setTransportLabel(
          configuredCallProviderRef.current === "cloudflare-turn"
            ? "Cloudflare TURN relay verified"
            : "Secure TURN relay verified",
        );
      } else if (rtcConnectedRef.current) {
        setTransportLabel("Secure audio connected · relay verification pending");
      }
    } catch (error) {
      appLogger.debug("calls", "[CallContext] selected ICE transport stats unavailable", error);
    }
  }

  function startTransportStats(pc: any): void {
    if (transportStatsTimerRef.current) clearInterval(transportStatsTimerRef.current);
    const inspect = async () => {
      if (transportStatsInFlightRef.current || pcRef.current !== pc) return;
      transportStatsInFlightRef.current = true;
      try {
        await inspectSelectedTransport(pc);
      } finally {
        transportStatsInFlightRef.current = false;
      }
    };
    void inspect();
    transportStatsTimerRef.current = setInterval(() => {
      if (pcRef.current !== pc || peerConnectionState(pc) === "closed") {
        if (transportStatsTimerRef.current) clearInterval(transportStatsTimerRef.current);
        transportStatsTimerRef.current = null;
        return;
      }
      void inspect();
    }, 3_000);
  }

  async function createPeerConnection(callId: string | null, role: "caller" | "callee") {
    if (!canUseWebRtc()) return null;
    signalingCallIdRef.current = callId;
    pendingLocalCandidatesRef.current = [];
    pendingRemoteCandidatesRef.current = [];
    appliedRemoteCandidateKeysRef.current.clear();
    localCandidateUploadChainRef.current = Promise.resolve();
    setTransportDetails(null);
    rtcConnectedRef.current = false;
    remoteTrackReceivedRef.current = false;
    inboundAudioBytesRef.current = 0;
    inboundAudioPacketsRef.current = 0;
    rtcMediaWatchdogAttemptRef.current = 0;
    const pc = new _RTCPeerConnection(iceConfigurationRef.current);
    pcRef.current = pc;
    pc.onicecandidate = (event: any) => {
      if (!event.candidate) return;
      const candidate = typeof event.candidate.toJSON === "function" ? event.candidate.toJSON() : event.candidate;
      const resolvedCallId = signalingCallIdRef.current;
      if (!resolvedCallId) {
        pendingLocalCandidatesRef.current.push(candidate);
        return;
      }
      void queueLocalCandidateUpload(resolvedCallId, candidate, role);
    };

    const registerRemoteStream = (stream: any, track?: any) => {
      remoteStreamRef.current = stream || remoteStreamRef.current;
      remoteTrackReceivedRef.current = true;
      try { if (track) track.enabled = true; } catch {}
      void soundService.setCallSpeakerMode(isSpeaker);
      const connected = peerIsConnected(pc);
      if (connected) {
        setMediaState("webrtc");
        setTransportLabel("Secure audio connected · verifying relay");
        startTransportStats(pc);
      } else {
        setMediaState("connecting");
      }
      appLogger.debug("calls", "[CallContext] remote audio track received", {
        connectionState: pc.connectionState,
        iceConnectionState: pc.iceConnectionState,
        provider: configuredCallProviderRef.current,
      });
    };

    pc.ontrack = (event: any) => registerRemoteStream(event.streams?.[0], event.track);
    // react-native-webrtc versions used by some existing preview binaries can
    // still deliver the legacy stream event. Supporting both prevents silent
    // one-way calls after an OTA JavaScript update.
    pc.onaddstream = (event: any) => registerRemoteStream(event.stream);

    const handleConnectionState = () => {
      const state = peerConnectionState(pc);
      if (state === "connected") {
        rtcConnectedRef.current = true;
        if (rtcDisconnectTimerRef.current) { clearTimeout(rtcDisconnectTimerRef.current); rtcDisconnectTimerRef.current = null; }
        void soundService.setCallSpeakerMode(isSpeaker);
        if (remoteTrackReceivedRef.current) {
          setMediaState("webrtc");
          setTransportLabel("Secure audio connected · verifying relay");
          startTransportStats(pc);
        } else {
          setMediaState("connecting");
        }
      } else if (state === "disconnected") {
        rtcConnectedRef.current = false;
        setMediaState("connecting");
        setTransportLabel(
          configuredCallProviderRef.current === "cloudflare-turn"
            ? "Reconnecting Cloudflare TURN…"
            : "Reconnecting secure audio…",
        );
        if (rtcDisconnectTimerRef.current) clearTimeout(rtcDisconnectTimerRef.current);
        rtcDisconnectTimerRef.current = setTimeout(() => {
          if (pcRef.current !== pc || peerConnectionState(pc) !== "disconnected") return;
          try { pc.restartIce?.(); } catch {}
          rtcDisconnectTimerRef.current = setTimeout(() => {
            if (pcRef.current !== pc || peerIsConnected(pc)) return;
            const active = activeCallRef.current;
            if (!active || active.state !== "active") return;
            if (!rtcProductionReadyRef.current) {
              closePeerConnection();
              setMediaState("fallback");
              setTransportLabel("Emergency fallback audio");
              startVoiceStreaming(active.callId);
              return;
            }
            setMediaState("failed");
            setTransportLabel("Secure audio disconnected");
            if (!mediaFailureAlertedRef.current) {
              mediaFailureAlertedRef.current = true;
              Alert.alert(
                "Call Audio Disconnected",
                "The secure relay lost its connection. End the call and try again after switching between Wi-Fi and mobile data.",
              );
            }
          }, 3_500);
        }, 2_000);
      } else if (state === "failed") {
        rtcConnectedRef.current = false;
        const active = activeCallRef.current;
        if (!active || active.state !== "active") {
          closePeerConnection();
          return;
        }
        if (!rtcProductionReadyRef.current) {
          closePeerConnection();
          setMediaState("fallback");
          setTransportLabel("Emergency fallback audio");
          startVoiceStreaming(active.callId);
          return;
        }
        setMediaState("failed");
        setTransportLabel("Secure audio connection failed");
        if (!mediaFailureAlertedRef.current) {
          mediaFailureAlertedRef.current = true;
          Alert.alert(
            "Call Audio Failed",
            "Cloudflare TURN could not establish media for this call. End the call and try again.",
          );
        }
      } else if (state === "closed") {
        rtcConnectedRef.current = false;
      }
    };
    pc.onconnectionstatechange = handleConnectionState;
    pc.oniceconnectionstatechange = handleConnectionState;
    return pc;
  }

  async function applyRemoteAnswer(callId: string, callData: any): Promise<boolean> {
    if (remoteAnswerAppliedRef.current || !callData?.answer || !pcRef.current || !canUseWebRtc()) {
      return remoteAnswerAppliedRef.current;
    }
    try {
      await pcRef.current.setRemoteDescription(new _RTCSessionDescription(JSON.parse(callData.answer)));
      remoteAnswerAppliedRef.current = true;
      await flushPendingRemoteCandidates();
      startCandidatePolling(callId, "caller");
      appLogger.debug("calls", "[CallContext] remote SDP answer applied");
      return true;
    } catch (error) {
      appLogger.warn("calls", "[CallContext] unable to apply remote SDP answer", error);
      return false;
    }
  }

  function startCandidatePolling(callId: string, role: "caller" | "callee") {
    if (candidatePollRef.current) clearInterval(candidatePollRef.current);
    const expectedPeer = pcRef.current;
    candidatePollInFlightRef.current = false;
    candidatePollRef.current = setInterval(async () => {
      if (!expectedPeer || pcRef.current !== expectedPeer) {
        clearInterval(candidatePollRef.current!);
        candidatePollRef.current = null;
        return;
      }
      if (candidatePollInFlightRef.current) return;
      candidatePollInFlightRef.current = true;
      try {
        const res = await api.getCallStatus(callId);
        if (pcRef.current !== expectedPeer || activeCallRef.current?.callId !== callId) return;
        const call = res.call as any;
        if (!call) return;
        const remoteCands: any[] = JSON.parse(
          role === "caller" ? (call.calleeCandidates || "[]") : (call.callerCandidates || "[]")
        );
        const applied = role === "caller" ? appliedCalleeCandRef.current : appliedCallerCandRef.current;
        for (let i = applied; i < remoteCands.length; i++) await addRemoteIceCandidate(remoteCands[i]);
        if (role === "caller") appliedCalleeCandRef.current = remoteCands.length;
        else appliedCallerCandRef.current = remoteCands.length;
      } catch {
        // Realtime trickle ICE is primary; polling is bounded recovery only.
      } finally {
        candidatePollInFlightRef.current = false;
      }
    }, 2_000);
  }

  // ── HTTP-based voice streaming (works through all proxies) ──────────────────
  async function startVoiceStreaming(callId: string) {
    if (isStreamingRef.current) return;
    appLogger.debug("calls", "[Voice] startVoiceStreaming callId:", callId, "platform:", Platform.OS);

    // A prior call is cleaned by the call-state lifecycle before this starts.
    // Reset the per-call queue/index without toggling the native audio mode off
    // and back on, which can itself introduce one-way audio on some Android OEMs.
    activeCallIdRef.current = callId;
    setMediaState("fallback");
    setTransportLabel("Emergency fallback audio");
    setIsSpeaker(false);
    nextFetchIndexRef.current = 0;
    isStreamingRef.current = true;
    playQueueRef.current = [];
    isPlayingRef.current = false;

    if (Platform.OS !== "web") {
      // Request mic permission
      try {
        const { granted, canAskAgain } = await Audio.requestPermissionsAsync();
        if (!granted) {
          isStreamingRef.current = false;
          Alert.alert(
            "Microphone Required",
            canAskAgain
              ? `${brandConfig.displayName} needs microphone access to make voice calls. Please allow when prompted.`
              : `Microphone access is blocked. Go to Settings → ${brandConfig.displayName} → allow Microphone to enable calls.`,
            canAskAgain
              ? [{ text: "OK" }]
              : [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Open Settings",
                    onPress: () => {
                      const { Linking } = require("react-native");
                      Linking.openSettings();
                    },
                  },
                ]
          );
          return;
        }
      } catch (e) {
        appLogger.warn("calls", "[Voice] Permission error:", e);
      }

      try { await soundService.setRecordingMode(true, false); } catch {}
      recordNextChunk(callId);
    }

    // Start receiving loop (works on all platforms)
    schedulePoll(callId);
  }

  function stopVoiceStreaming() {
    appLogger.debug("calls", "[Voice] stopVoiceStreaming");
    isStreamingRef.current = false;
    activeCallIdRef.current = null;

    if (pollTimerRef.current) { clearTimeout(pollTimerRef.current); pollTimerRef.current = null; }
    if (recordingRetryTimerRef.current) { clearTimeout(recordingRetryTimerRef.current); recordingRetryTimerRef.current = null; }
    if (activePlaybackTimerRef.current) { clearTimeout(activePlaybackTimerRef.current); activePlaybackTimerRef.current = null; }

    const recording = recordingRef.current;
    recordingRef.current = null;
    if (recording) void recording.stopAndUnloadAsync().catch(() => undefined);

    const sound = activePlaybackSoundRef.current;
    activePlaybackSoundRef.current = null;
    if (sound) void sound.stopAsync().catch(() => undefined).finally(() => sound.unloadAsync().catch(() => undefined));

    const playbackUri = activePlaybackUriRef.current;
    activePlaybackUriRef.current = null;
    if (playbackUri) void FileSystem.deleteAsync(playbackUri, { idempotent: true }).catch(() => undefined);

    playQueueRef.current = [];
    isPlayingRef.current = false;
    void soundService.setRecordingMode(false).catch(() => undefined);
  }

  // ── Record + upload loop ─────────────────────────────────────────────────────
  async function recordNextChunk(callId: string) {
    if (!isStreamingRef.current || activeCallIdRef.current !== callId) return;
    if (mutedRef.current || isPlayingRef.current) {
      // Emergency fallback is deliberately half-duplex while remote audio is
      // playing. This prevents the speaker output from being re-recorded and
      // sent back as a loud self-echo. Production calls stay on native WebRTC.
      recordingRetryTimerRef.current = setTimeout(() => recordNextChunk(callId), 160);
      return;
    }

    try {
      const { recording: rec } = await Audio.Recording.createAsync(CHUNK_OPTIONS as any);
      recordingRef.current = rec;

      const chunkDurationMs = fallbackChunkMsRef.current;
      await new Promise<void>((r) => setTimeout(r, chunkDurationMs));

      if (!isStreamingRef.current || activeCallIdRef.current !== callId) {
        try { await rec.stopAndUnloadAsync(); } catch {}
        return;
      }

      await rec.stopAndUnloadAsync();
      recordingRef.current = null;
      const uri = rec.getURI();

      if (uri) {
        try {
          const b64 = await FileSystem.readAsStringAsync(uri, {
            encoding: FileSystem.EncodingType.Base64,
          });
          await api.uploadAudioChunk(callId, b64, CHUNK_EXT);
          appLogger.debug("calls", "[Voice] Uploaded chunk ext:", CHUNK_EXT, "len:", b64.length);
        } catch (e) {
          appLogger.warn("calls", "[Voice] Upload error:", e);
        }
        try { await FileSystem.deleteAsync(uri, { idempotent: true }); } catch {}
      }
    } catch (e) {
      appLogger.warn("calls", "[Voice] Record error:", e);
      recordingRef.current = null;
      await new Promise<void>((r) => setTimeout(r, 500));
    }

    if (isStreamingRef.current && activeCallIdRef.current === callId) {
      recordNextChunk(callId);
    }
  }

  // ── Poll + play loop ─────────────────────────────────────────────────────────
  function schedulePoll(callId: string) {
    if (!isStreamingRef.current || activeCallIdRef.current !== callId) return;
    pollTimerRef.current = setTimeout(
      () => pollChunks(callId),
      fallbackPollIntervalMs(fallbackChunkMsRef.current),
    );
  }

  async function pollChunks(callId: string) {
    if (!isStreamingRef.current || activeCallIdRef.current !== callId) return;
    try {
      const res = await api.fetchAudioChunks(callId, nextFetchIndexRef.current);
      const resAny = res as any;
      const chunks = Array.isArray(resAny.chunks) ? resAny.chunks : resAny.chunks?.chunks || [];
      if (chunks && chunks.length > 0) {
        // Advance past every received index even when the media itself is stale,
        // otherwise an old backlog would be fetched repeatedly after reconnects.
        for (const chunk of chunks) {
          if (chunk.index >= nextFetchIndexRef.current) {
            nextFetchIndexRef.current = chunk.index + 1;
          }
        }

        const serverTime = Number(resAny.serverTime || Date.now());
        const freshChunks = chunks.filter((chunk: any) => {
          const capturedAt = Number(chunk?.ts);
          return !Number.isFinite(capturedAt) || Math.max(0, serverTime - capturedAt) <= 2_000;
        });
        appLogger.debug(
          "calls",
          "[Voice] Got",
          chunks.length,
          "chunks (fresh:",
          freshChunks.length,
          ") next:",
          nextFetchIndexRef.current,
        );

        // Real-time speech is more important than guaranteed delivery. Play only
        // the newest fresh chunk and discard any backlog that would create the
        // reported 8–10 second delay.
        const latest = freshChunks[freshChunks.length - 1];
        if (latest?.data) {
          playQueueRef.current = [{ data: latest.data, ext: latest.ext ?? ".m4a" }];
          if (!isPlayingRef.current) drainQueue();
        }
      }
    } catch {}
    schedulePoll(callId);
  }

  // ── Playback queue ────────────────────────────────────────────────────────────
  function enqueueChunk(b64: string, ext = ".m4a") {
    playQueueRef.current.push({ data: b64, ext });
    if (!isPlayingRef.current) drainQueue();
  }

  async function drainQueue() {
    if (!isStreamingRef.current || playQueueRef.current.length === 0) {
      isPlayingRef.current = false;
      return;
    }
    isPlayingRef.current = true;
    const { data, ext } = playQueueRef.current.shift()!;
    const androidHint = ext.replace(".", "");
    const tempUri = `${FileSystem.cacheDirectory}athoo_rx_${Date.now()}${ext}`;
    activePlaybackUriRef.current = tempUri;
    try {
      await FileSystem.writeAsStringAsync(tempUri, data, { encoding: FileSystem.EncodingType.Base64 });
      if (!isStreamingRef.current) throw new Error("CALL_ENDED");
      const { sound } = await Audio.Sound.createAsync(
        { uri: tempUri, overrideFileExtensionAndroid: androidHint },
        { shouldPlay: true, volume: 1, progressUpdateIntervalMillis: 100 },
      );
      activePlaybackSoundRef.current = sound;

      let done = false;
      const advance = async () => {
        if (done) return;
        done = true;
        if (activePlaybackTimerRef.current) { clearTimeout(activePlaybackTimerRef.current); activePlaybackTimerRef.current = null; }
        if (activePlaybackSoundRef.current === sound) activePlaybackSoundRef.current = null;
        if (activePlaybackUriRef.current === tempUri) activePlaybackUriRef.current = null;
        try { await sound.stopAsync(); } catch {}
        try { await sound.unloadAsync(); } catch {}
        try { await FileSystem.deleteAsync(tempUri, { idempotent: true }); } catch {}
        if (isStreamingRef.current) void drainQueue();
        else isPlayingRef.current = false;
      };

      activePlaybackTimerRef.current = setTimeout(() => void advance(), fallbackChunkMsRef.current + 180);
      sound.setOnPlaybackStatusUpdate((status) => {
        if (status.isLoaded && status.didJustFinish) void advance();
      });
    } catch (error) {
      if (activePlaybackUriRef.current === tempUri) activePlaybackUriRef.current = null;
      try { await FileSystem.deleteAsync(tempUri, { idempotent: true }); } catch {}
      if (String((error as Error)?.message) !== "CALL_ENDED") {
        appLogger.warn("calls", "[Voice] Chunk play error (ext:", ext, "):", error);
      }
      if (isStreamingRef.current) void drainQueue();
      else isPlayingRef.current = false;
    }
  }

  const presentIncomingCall = useCallback((rawCall: any) => {
    if (!rawCall?.id || closedCallIdsRef.current.includes(rawCall.id)) return;
    if (rawCall.status && rawCall.status !== "ringing") return;
    const ringingExpiresAt = callStartedAtMs(rawCall.createdAt) + OUTGOING_CALL_TIMEOUT_MS;
    if (ringingExpiresAt <= Date.now()) return;
    const existing = activeCallRef.current;
    if (existing?.callId === rawCall.id && existing.state === "incoming") {
      setActiveCall((previous) => previous ? {
        ...previous,
        offer: rawCall.offer || previous.offer,
        service: rawCall.service || previous.service,
        profileImage: rawCall.callerProfileImage || previous.profileImage,
      } : null);
      return;
    }
    if (existing) return;
    const initials = (rawCall.callerName || "??")
      .split(" ")
      .map((name: string) => name[0])
      .join("")
      .toUpperCase()
      .slice(0, 2);

    setActiveCall({
      callId: rawCall.id,
      callerId: rawCall.callerId,
      callerName: rawCall.callerName || "Unknown",
      callerInitials: initials,
      callerColor: rawCall.callerColor || brandConfig.colors.secondary,
      profileImage: rawCall.callerProfileImage || undefined,
      service: rawCall.service,
      direction: "incoming",
      state: "incoming",
      ringingExpiresAt,
      offer: rawCall.offer || undefined,
    });
  }, [setActiveCall]);

  // Realtime is the primary incoming-call channel. This removes the previous
  // two-second API loop that kept the mobile app and Render/Neon busy even when
  // no calls existed.
  useEffect(() => {
    if (!user) return;
    return realtime.on((message) => {
      if (message.type === "call:incoming") {
        presentIncomingCall(message.payload?.call);
        return;
      }

      const current = activeCallRef.current;
      if (message.type === "call:ice-candidate") {
        const payload = message.payload as any;
        if (!current || current.callId !== payload?.callId) return;
        const localRole = current.direction === "outgoing" ? "caller" : "callee";
        if (payload?.role === localRole) return;
        void addRemoteIceCandidate(payload?.candidate);
        return;
      }

      if (message.type === "call:mute") {
        const payload = message.payload as any;
        if (!current || current.callId !== payload?.callId) return;
        // Only reflects the counterpart's mute on our UI. It must never call
        // setMuted (which would mute our own microphone).
        setRemoteMutedState(Boolean(payload?.muted));
        return;
      }

      const callData = message.payload?.call as any;
      if (!callData?.id) return;
      if (message.type === "call:rejected" || message.type === "call:ended") {
        const dismissed = dismissCall(callData.id);
        if (dismissed && message.type === "call:rejected" && current?.direction === "outgoing") {
          showInfo(tr("Call declined"));
        }
        return;
      }
      if (!current || current.callId !== callData.id) return;

      if (message.type === "call:accepted") {
        // The same event is emitted to both participants. Only the caller may
        // apply the callee's SDP answer; applying it on the receiver would set
        // its own answer as a remote description and break media negotiation.
        if (current.direction === "outgoing") {
          void applyRemoteAnswer(callData.id, callData);
        }
        const startedAt = callStartedAtMs(callData.startedAt, current.startedAt ?? Date.now());
        setActiveCall((previous) => previous ? { ...previous, state: "active", startedAt } : null);
        if (outgoingTimeoutRef.current) { clearTimeout(outgoingTimeoutRef.current); outgoingTimeoutRef.current = null; }
        return;
      }

    });
  }, [user, presentIncomingCall, dismissCall, setActiveCall, showInfo, tr]);

  const ringingCallId = activeCall?.state === "incoming" ? activeCall.callId : null;
  const ringingExpiresAt = activeCall?.ringingExpiresAt;
  useEffect(() => {
    if (!ringingCallId) return;
    let checking = false;
    let disposed = false;

    function dismissRingingCall() {
      const current = activeCallRef.current;
      if (!ringingCallId || disposed || current?.callId !== ringingCallId || current.state !== "incoming") return;
      dismissCall(ringingCallId);
    }

    async function reconcileRingingCall() {
      if (checking || appStateRef.current !== "active" || !ringingCallId) return;
      checking = true;
      try {
        const { call } = await api.getCallStatus(ringingCallId);
        if (call?.status === "ended" || call?.status === "rejected") dismissRingingCall();
      } catch {
        // The local ringing deadline still closes the UI if connectivity is lost.
      } finally {
        checking = false;
      }
    }

    void reconcileRingingCall();
    const poll = setInterval(reconcileRingingCall, 2500);
    const remaining = ringingExpiresAt === undefined ? OUTGOING_CALL_TIMEOUT_MS : ringingExpiresAt - Date.now();
    const deadline = setTimeout(dismissRingingCall, Math.min(OUTGOING_CALL_TIMEOUT_MS, Math.max(0, remaining)));
    const foreground = AppState.addEventListener("change", next => {
      if (next === "active") void reconcileRingingCall();
    });
    return () => {
      disposed = true;
      clearInterval(poll);
      clearTimeout(deadline);
      foreground.remove();
    };
  }, [ringingCallId, ringingExpiresAt, dismissCall]);

  // A conservative foreground-only poll remains as recovery for sleeping mobile
  // sockets. It runs immediately on login/foreground and then every 30 seconds,
  // rather than every two seconds.
  useEffect(() => {
    if (!user) {
      if (incomingPollRef.current) clearInterval(incomingPollRef.current);
      incomingPollRef.current = null;
      return;
    }

    async function checkIncoming() {
      if (appStateRef.current !== "active" || activeCallRef.current) return;
      try {
        const response = await api.getIncomingCall();
        presentIncomingCall(response.call);
      } catch {
        // A fallback poll must never destabilize the active session.
      }
    }

    void checkIncoming();
    incomingPollRef.current = setInterval(checkIncoming, 30_000);

    const sub = AppState.addEventListener("change", (next: AppStateStatus) => {
      appStateRef.current = next;
      const state = activeCallRef.current?.state;
      if (next === "active") {
        void refreshCallConfiguration();
        if (state === "incoming") {
          soundService.startRingtone("incoming").catch(() => {});
        } else if (state === "outgoing") {
          soundService.startRingtone("outgoing").catch(() => {});
        }
        void checkIncoming();
      } else {
        // Background/killed-app recovery is owned by the native call notification
        // channel. Stop app-managed audio to prevent a double ringtone.
        soundService.stopRingtone().catch(() => {});
      }
    });

    return () => {
      if (incomingPollRef.current) clearInterval(incomingPollRef.current);
      incomingPollRef.current = null;
      sub.remove();
    };
  }, [user, presentIncomingCall]);

  // ── Simulate incoming call ──────────────────────────────────────────────────
  const simulateIncomingCall = useCallback((callerName: string, service?: string) => {
    const initials = callerName.split(" ").map((n) => n[0]).join("").toUpperCase().slice(0, 2);
    setActiveCall({
      callId: Date.now().toString(),
      callerId: "sim_" + Date.now(),
      callerName,
      callerInitials: initials,
      callerColor: brandConfig.colors.secondary,
      service,
      direction: "incoming",
      state: "incoming",
    });
  }, []);

  // ── Start outgoing call ─────────────────────────────────────────────────────
  const startOutgoingCall = useCallback(async (
    receiverId: string,
    receiverName: string,
    service?: string,
    receiverColor?: string,
    receiverProfileImage?: string | null,
  ) => {
    if (!user || activeCallRef.current || !beginCallAction("starting")) return;

    const myInitials = (user.name || "Me").split(" ").map((n: string) => n[0]).join("").toUpperCase().slice(0, 2);
    const receiverInitials = receiverName.split(" ").map((n) => n[0]).join("").toUpperCase().slice(0, 2);
    const pendingCallId = `pending-outgoing-${Date.now()}`;
    const pendingCall: ActiveCall = {
      callId: pendingCallId,
      callerId: user.id,
      callerName: receiverName,
      callerInitials: receiverInitials,
      callerColor: receiverColor || brandConfig.colors.primary,
      profileImage: receiverProfileImage || undefined,
      service,
      direction: "outgoing",
      state: "outgoing",
    };
    let serverCallId: string | null = null;

    setActiveCall(pendingCall);
    setMediaState("connecting");
    setTransportLabel("Preparing secure call");
    try { guardedPush("/call" as any); } catch {}

    try {
      await refreshCallConfiguration();
      mediaFailureAlertedRef.current = false;
      remoteAnswerAppliedRef.current = false;

      if (rtcProductionReadyRef.current && !canUseWebRtc()) {
        throw new Error("SECURE_CALL_RUNTIME_UNAVAILABLE");
      }

      let offerSdp: string | undefined;
      if (canUseWebRtc()) {
        const pc = await createPeerConnection(null, "caller");
        if (pc) {
          await soundService.setCallSpeakerMode(isSpeaker);
          const stream = await (require("react-native-webrtc").mediaDevices.getUserMedia)(VOICE_MEDIA_CONSTRAINTS);
          if (!stream) throw new Error("MICROPHONE_STREAM_UNAVAILABLE");
          localStreamRef.current = stream;
          stream.getTracks().forEach((track: any) => pc.addTrack(track, stream));
          const offer = await pc.createOffer({ offerToReceiveAudio: true });
          await pc.setLocalDescription(offer);
          offerSdp = JSON.stringify(offer);
        }
      }

      const res = await api.startCall({
        receiverId,
        callerName: user.name,
        callerInitials: myInitials,
        callerColor: (user as any).profileColor || brandConfig.colors.primary,
        service,
        offer: offerSdp,
      });
      const call = res.call as { id: string; createdAt?: string };
      serverCallId = call.id;

      const confirmedCall: ActiveCall = { ...pendingCall, callId: serverCallId };
      if (closedCallIdsRef.current.includes(serverCallId)) {
        dismissCall(pendingCallId);
        return;
      }
      setActiveCall((previous) => previous?.callId === pendingCallId ? confirmedCall : previous);

      if (pcRef.current && canUseWebRtc()) {
        void flushPendingLocalCandidates(call.id, "caller");
      }

      if (outgoingStatusPollRef.current) clearInterval(outgoingStatusPollRef.current);
      if (outgoingTimeoutRef.current) clearTimeout(outgoingTimeoutRef.current);

      const ringingDeadline = callStartedAtMs(call.createdAt) + OUTGOING_CALL_TIMEOUT_MS;
      outgoingTimeoutRef.current = setTimeout(async () => {
        const current = activeCallRef.current;
        if (!serverCallId || current?.callId !== serverCallId || current.state !== "outgoing") return;

        // The receiver may have accepted just before the deadline, while our socket slept.
        const status = await api.getCallStatus(serverCallId).then(({ call }) => call?.status).catch(() => undefined);
        if (status === "active" || activeCallRef.current?.callId !== serverCallId || activeCallRef.current.state !== "outgoing") return;
        dismissCall(serverCallId);
        if (!status || status === "ringing") void api.endCall(serverCallId).catch(() => undefined);
        showInfo(tr(status === "rejected" ? "Call declined" : "No answer"));
      }, Math.min(OUTGOING_CALL_TIMEOUT_MS, Math.max(0, ringingDeadline - Date.now())));

      outgoingStatusPollInFlightRef.current = false;
      outgoingStatusPollRef.current = setInterval(async () => {
        if (outgoingStatusPollInFlightRef.current || !serverCallId) return;
        outgoingStatusPollInFlightRef.current = true;
        try {
          const statusRes = await api.getCallStatus(serverCallId);
          if (activeCallRef.current?.callId !== serverCallId) return;
          const callData = statusRes.call as any;
          const status = callData?.status;
          if (status === "rejected" || status === "ended") {
            if (dismissCall(serverCallId) && status === "rejected") showInfo(tr("Call declined"));
            return;
          }
          await applyRemoteAnswer(serverCallId, callData);
          if (activeCallRef.current?.callId !== serverCallId) return;

          if (status === "active") {
            if (outgoingTimeoutRef.current) {
              clearTimeout(outgoingTimeoutRef.current);
              outgoingTimeoutRef.current = null;
            }
            const startedAt = callStartedAtMs(callData?.startedAt);
            setActiveCall((previous) => previous ? { ...previous, state: "active", startedAt } : null);
            if (!canUseWebRtc() || remoteAnswerAppliedRef.current) {
              clearInterval(outgoingStatusPollRef.current!);
              outgoingStatusPollRef.current = null;
            }
          }
        } catch {
        } finally {
          outgoingStatusPollInFlightRef.current = false;
        }
      }, 1_000);
    } catch (error) {
      appLogger.error("calls", "[CallContext] secure WebRTC setup failed before dialing", error);
      if (serverCallId) void api.endCall(serverCallId).catch(() => undefined);
      closePeerConnection();
      stopVoiceStreaming();
      resetCallUiState();
      if (
        activeCallRef.current?.callId === pendingCallId ||
        activeCallRef.current?.callId === serverCallId
      ) {
        activeCallRef.current = null;
        setActiveCall(null);
      }
      setMediaState("failed");
      setTransportLabel("Call setup failed");
      const code = String((error as Error)?.message || "");
      Alert.alert(
        code === "SECURE_CALL_RUNTIME_UNAVAILABLE" ? "Secure Call Unavailable" : "Call Could Not Start",
        code === "SECURE_CALL_RUNTIME_UNAVAILABLE"
          ? "Secure calling is configured, but this installed app build cannot start WebRTC."
          : apiErrorToMessage(error, "Athoo could not prepare the microphone or connect the call. Please try again."),
      );
    } finally {
      finishCallAction("starting");
    }
  }, [user, isSpeaker, beginCallAction, finishCallAction, resetCallUiState, dismissCall, setActiveCall, showInfo, tr]);

  // Accept incoming call
  const acceptCall = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current || current.state !== "incoming" || !beginCallAction("accepting")) return;

    try {
      await soundService.stopRingtone().catch(() => {});
      await refreshCallConfiguration();
      if (activeCallRef.current?.callId !== current.callId) return;
      mediaFailureAlertedRef.current = false;
      setMediaState("connecting");
      if (rtcProductionReadyRef.current && (!canUseWebRtc() || !current.offer)) {
        setMediaState("failed");
        setTransportLabel("Secure audio unavailable");
        dismissCall(current.callId);
        try { await api.rejectCall(current.callId); } catch {}
        Alert.alert(
          "Call Could Not Connect",
          "The secure call offer was unavailable. Ask the caller to try again.",
        );
        return;
      }

      let answerSdp: string | undefined;
      if (canUseWebRtc() && current.offer) {
        try {
          const pc = await createPeerConnection(current.callId, "callee");
          if (pc) {
            await pc.setRemoteDescription(new _RTCSessionDescription(JSON.parse(current.offer)));
            await soundService.setCallSpeakerMode(isSpeaker);
            const stream = await (require("react-native-webrtc").mediaDevices.getUserMedia)(VOICE_MEDIA_CONSTRAINTS);
            if (!stream) throw new Error("Microphone stream was not created");
            if (activeCallRef.current?.callId !== current.callId) {
              stream.getTracks().forEach((track: { stop: () => void }) => track.stop());
              closePeerConnection();
              return;
            }
            localStreamRef.current = stream;
            stream.getTracks().forEach((track: any) => pc.addTrack(track, stream));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            answerSdp = JSON.stringify(answer);
            await flushPendingLocalCandidates(current.callId, "callee");
            startCandidatePolling(current.callId, "callee");
          }
        } catch (error) {
          if (activeCallRef.current?.callId !== current.callId) {
            closePeerConnection();
            return;
          }
          appLogger.error("calls", "[CallContext] secure WebRTC setup failed while answering", error);
          closePeerConnection();
          stopVoiceStreaming();
          resetCallUiState();
          setMediaState("failed");
          setTransportLabel("Secure audio could not start");
          dismissCall(current.callId);
          try { await api.rejectCall(current.callId); } catch {}
          Alert.alert(
            "Call Could Not Connect",
            "Athoo could not prepare the microphone and secure audio relay. Check microphone permission and ask the caller to try again.",
          );
          return;
        }
      }

      if (activeCallRef.current?.callId !== current.callId) return;
      let acceptedCall: any;
      try {
        const response = await api.acceptCall(current.callId, { answer: answerSdp });
        acceptedCall = response.call;
      } catch (error) {
        if (activeCallRef.current?.callId !== current.callId) return;
        closePeerConnection();
        stopVoiceStreaming();
        resetCallUiState();
        setMediaState("idle");
        setTransportLabel("Checking secure audio");
        const pending = activeCallRef.current;
        if (
          pending?.callId === current.callId &&
          pending.state === "incoming" &&
          appStateRef.current === "active"
        ) {
          void soundService.startRingtone("incoming").catch(() => {});
        }
        Alert.alert("Call Failed", apiErrorToMessage(error, "The call could not be accepted."));
        return;
      }

      if (activeCallRef.current?.callId !== current.callId) return;
      const startedAt = callStartedAtMs(acceptedCall?.startedAt);
      setActiveCall((p) => p ? { ...p, state: "active", startedAt } : null);
      try { guardedPush("/call" as any); } catch {}
    } finally {
      finishCallAction("accepting");
    }
  }, [isSpeaker, beginCallAction, finishCallAction, resetCallUiState, dismissCall, setActiveCall]);

  // ── Reject call ─────────────────────────────────────────────────────────────
  const rejectCall = useCallback(async () => {
    const callId = activeCallRef.current?.callId;
    if (!callId || !beginCallAction("rejecting")) return;
    dismissCall(callId);
    try {
      await api.rejectCall(callId);
    } catch (error) {
      appLogger.warn("calls", "[CallContext] reject call request failed", error);
    } finally {
      finishCallAction("rejecting");
    }
  }, [beginCallAction, dismissCall, finishCallAction]);

  const endCall = useCallback(async () => {
    const callId = activeCallRef.current?.callId;
    if (!callId || !beginCallAction("ending")) return;
    dismissCall(callId);
    try {
      try {
        await api.endCall(callId);
      } catch (error) {
        const status = (error as { status?: number })?.status;
        if (status && status < 500) throw error;
        // The server end operation is idempotent. Retry a dropped request once.
        await api.endCall(callId);
      }
      void soundService.playSuccess();
    } catch (error) {
      appLogger.warn("calls", "[CallContext] end call request failed", error);
    } finally {
      finishCallAction("ending");
    }
  }, [beginCallAction, dismissCall, finishCallAction]);

  return (
    <CallContext.Provider value={{ activeCall, callDuration, isMuted, remoteMuted, isSpeaker, mediaState, transportLabel, transportDetails, callAction, setMuted, setSpeaker, startOutgoingCall, simulateIncomingCall, acceptCall, rejectCall, endCall }}>
      {children}
      {activeCall?.state === "incoming" && (
        <IncomingCallOverlay call={activeCall} action={callAction} onAccept={acceptCall} onReject={rejectCall} />
      )}
      {(activeCall?.state === "outgoing" || activeCall?.state === "active") &&
      pathname !== "/call" && (
        <ActiveCallBanner
          call={activeCall}
          duration={callDuration}
          action={callAction}
          onEnd={endCall}
        />
      )}
    </CallContext.Provider>
  );
}

const createCallStyles = (theme: AthooTheme) => StyleSheet.create({
  incomingOverlay: {
    position: "absolute", width: "94%", zIndex: 9999, maxWidth: 480, alignSelf: "center",
    borderRadius: theme.radius.lg, borderWidth: 1, borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface, ...theme.shadows.md,
  },
  incomingContent: { padding: 14, gap: 12 },
  incomingLabel: { ...theme.typography.label, color: theme.colors.textSecondary },
  callerSection: { flexDirection: "row", alignItems: "center", gap: 12 },
  callerCopy: { flex: 1, minWidth: 0, gap: 3 },
  callerAvatar: { width: 52, height: 52, borderRadius: 26, flexShrink: 0, backgroundColor: theme.colors.surfaceAlt },
  avatarFallback: { alignItems: "center", justifyContent: "center" },
  callerAvatarText: { ...theme.typography.h3, color: theme.colors.primary },
  callerName: { ...theme.typography.h3, color: theme.colors.text },
  callerService: { ...theme.typography.caption, color: theme.colors.textSecondary },
  callActions: { flexDirection: "row", gap: 8 },
  declineButton: { flex: 1, minWidth: 0, minHeight: redesign.control.standardHeight, padding: 8, borderColor: theme.colors.border },
  acceptButton: { flex: 1, minWidth: 0, minHeight: redesign.control.standardHeight, padding: 8, shadowOpacity: 0, elevation: 0 },
  actionButtonDisabled: { opacity: redesign.visual.disabledOpacity },
  activeBanner: {
    position: "absolute", width: "94%", zIndex: 8888,
    maxWidth: 480, alignSelf: "center", flexDirection: "row", alignItems: "center",
    paddingHorizontal: 8, paddingVertical: 4, gap: 8,
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.md, borderWidth: 1,
    borderColor: theme.colors.border, ...theme.shadows.sm,
  },
  activeCaller: { flex: 1, minWidth: 0, minHeight: redesign.control.compactHeight, flexDirection: "row", alignItems: "center", gap: 8, padding: 4 },
  activeAvatar: { width: 32, height: 32, borderRadius: 16, flexShrink: 0, backgroundColor: theme.colors.surfaceAlt },
  activeAvatarText: { ...theme.typography.label, color: theme.colors.primary },
  activeName: { ...theme.typography.label, color: theme.colors.text },
  endBannerBtn: { width: redesign.control.iconButtonSize, height: redesign.control.iconButtonSize, flexShrink: 0, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.surfaceAlt },
});
