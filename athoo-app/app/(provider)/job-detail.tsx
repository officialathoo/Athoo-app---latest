import { formatBookingElapsed } from "@/services/bookingClock";
import { Icon } from "@/components/ui/Icon";
import { BookingProgress, ProviderJobChecklist, ProviderCompletionSummary, Skeleton } from "@/components/design";
import { VideoPlayer } from "@/components/ui/VideoPlayer";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import * as Location from "expo-location";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  AppState,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  ActivityIndicator,
} from "react-native";
import { brandConfig } from "@/config/brand";
import { openExternalMap, openExternalMapSearch } from "@/services/externalMaps";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/context/ThemeContext";
import { useLang } from "@/context/LanguageContext";
import type { AthooTheme } from "@/design/theme";
import { Button } from "@/components/ui/Button";
import { useAuth } from "@/context/AuthContext";
import { useBookings, Booking } from "@/context/BookingContext";
import { useChat } from "@/context/ChatContext";
import { useCall } from "@/context/CallContext";
import { useNotifications } from "@/context/NotificationContext";
import { api } from "@/services/api";
import { shareBookingInvoice } from "@/utils/bookingInvoicePdf";
import { OpenStreetMapPreview } from "@/components/maps/OpenStreetMapPreview";
import { useRoadRoute } from "@/hooks/useRoadRoute";
import { getFastForegroundLocation, cacheForegroundLocation } from "@/services/location";
import { apiErrorToMessage } from "@/lib/apiError";
import { PrivateImage } from "@/services/storage";

type LiveCoords = {
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  updatedAt?: string;
};

function isValidLatLng(latitude?: number | null, longitude?: number | null) {
  return (
    typeof latitude === "number" && Number.isFinite(latitude) && latitude >= -90 && latitude <= 90 &&
    typeof longitude === "number" && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180
  );
}

function toNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function getBookingLatLng(booking: any) {
  const latCandidates = [
    booking?.customerLat,
    booking?.customerLatitude,
    booking?.lat,
    booking?.latitude,
    booking?.pickedLat,
  ];

  const lngCandidates = [
    booking?.customerLng,
    booking?.customerLongitude,
    booking?.lng,
    booking?.longitude,
    booking?.pickedLng,
  ];

  const lat = latCandidates.map(toNumber).find((v) => typeof v === "number");
  const lng = lngCandidates.map(toNumber).find((v) => typeof v === "number");

  if (typeof lat === "number" && typeof lng === "number" && isValidLatLng(lat, lng)) {
    return { lat: lat as number, lng: lng as number };
  }

  return null;
}

function getProviderLatLng(booking: any) {
  const latCandidates = [
    booking?.providerLat,
    booking?.providerLatitude,
    booking?.liveProviderLat,
    booking?.currentProviderLat,
    booking?.workerLat,
  ];

  const lngCandidates = [
    booking?.providerLng,
    booking?.providerLongitude,
    booking?.liveProviderLng,
    booking?.currentProviderLng,
    booking?.workerLng,
  ];

  const lat = latCandidates.map(toNumber).find((v) => typeof v === "number");
  const lng = lngCandidates.map(toNumber).find((v) => typeof v === "number");

  if (typeof lat === "number" && typeof lng === "number" && isValidLatLng(lat, lng)) {
    return { latitude: lat as number, longitude: lng as number };
  }

  return null;
}

function formatLastUpdated(updatedAt?: string) {
  if (!updatedAt) return "Not synced yet";
  const d = new Date(updatedAt);
  if (Number.isNaN(d.getTime())) return "Not synced yet";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

async function openCoordsInMaps(latitude: number, longitude: number, label?: string) {
  const opened = await openExternalMap({ latitude, longitude, label });
  if (!opened) {
    Alert.alert("Unable to Open Maps", "No external map destination is configured for this device.");
  }
}

// ── Custom map markers ────────────────────────────────────────────────────────

function AthooMarker() {
  const { theme } = useTheme();
  return (
    <View style={{ alignItems: "center" }}>
      <View style={{
        width: 52, height: 52, borderRadius: 26,
        backgroundColor: theme.colors.primary,
        alignItems: "center", justifyContent: "center",
        borderWidth: 3, borderColor: theme.colors.white,
        shadowColor: theme.colors.shadow, shadowOpacity: 0.35, shadowRadius: 8,
        shadowOffset: { width: 0, height: 3 }, elevation: 10,
        overflow: "hidden",
      }}>
        <Image
          source={brandConfig.assets.mark}
          style={{ width: 38, height: 38 }}
          resizeMode="contain"
        />
      </View>
      <View style={{
        width: 0, height: 0,
        borderLeftWidth: 10, borderRightWidth: 10, borderTopWidth: 16,
        borderLeftColor: "transparent", borderRightColor: "transparent",
        borderTopColor: theme.colors.primary, marginTop: -3,
      }} />
    </View>
  );
}

function JobSiteMarker() {
  const { theme } = useTheme();
  return (
    <View style={{ alignItems: "center" }}>
      <View style={{
        width: 40, height: 40, borderRadius: 20,
        backgroundColor: theme.colors.secondary,
        alignItems: "center", justifyContent: "center",
        borderWidth: 3, borderColor: theme.colors.white,
        shadowColor: theme.colors.shadow, shadowOpacity: 0.3, shadowRadius: 6, elevation: 8,
      }}>
        <Icon name="home" size={18} color={theme.colors.white} />
      </View>
      <View style={{
        width: 0, height: 0,
        borderLeftWidth: 7, borderRightWidth: 7, borderTopWidth: 11,
        borderLeftColor: "transparent", borderRightColor: "transparent",
        borderTopColor: theme.colors.secondary, marginTop: -2,
      }} />
    </View>
  );
}

export default function JobDetailScreen() {
  const { theme } = useTheme();
  const { translate: tr, isUrdu } = useLang();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { bookingId } = useLocalSearchParams<{ bookingId: string }>();
  const { user } = useAuth();
  const { bookings, updateBookingStatus, loadBookings } = useBookings();
  const { getOrCreateChat } = useChat();
  const { startOutgoingCall } = useCall();
  const { addNotification } = useNotifications();
  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === "web" ? 67 : insets.top;

  const [expandedDescriptionId, setExpandedDescriptionId] = useState<string | null>(null);
  const [storedBooking, setBooking] = useState<Booking | null>(null);
  // Never render a previous route's booking or an account's cached booking.
  const booking = storedBooking?.id === bookingId && storedBooking.providerId === user?.id ? storedBooking : null;
  const requestKey = bookingId && user?.id ? JSON.stringify([user.id, bookingId]) : null;
  const activeRequestKey = useRef(requestKey);
  activeRequestKey.current = requestKey;
  const bookingRequestRef = useRef<{ key: string } | null>(null);
  const deniedRequestKey = useRef<string | null>(null);
  const [sharingPdf, setSharingPdf] = useState(false);
  const [showArriveOtp, setShowArriveOtp] = useState(false);
  const [showCompleteOtp, setShowCompleteOtp] = useState(false);
  const [otpInput, setOtpInput] = useState("");
  const [otpError, setOtpError] = useState("");
  const [isVerifying, setIsVerifying] = useState(false);
  const [isGenCompletePin, setIsGenCompletePin] = useState(false);
  const [isAccepting, setIsAccepting] = useState(false);
  const [isDeclining, setIsDeclining] = useState(false);
  const [showCounterModal, setShowCounterModal] = useState(false);
  const [counterAmount, setCounterAmount] = useState("");
  const [counterMessage, setCounterMessage] = useState("");
  const [isCountering, setIsCountering] = useState(false);
  const [bookingLoadState, setBookingLoadState] = useState<{
    key: string;
    status: "loading" | "ready" | "error";
    error?: string;
  } | null>(null);
  const [elapsed, setElapsed] = useState("00:00");
  const [showInvoiceModal, setShowInvoiceModal] = useState(false);
  const [isMarkingReceived, setIsMarkingReceived] = useState(false);
  const [openingChat, setOpeningChat] = useState(false);

  const [providerLiveCoords, setProviderLiveCoords] = useState<LiveCoords | null>(null);
  const [locationPermission, setLocationPermission] = useState<
    "unknown" | "granted" | "denied"
  >("unknown");
  const [liveSyncing, setLiveSyncing] = useState(false);
  const [enRoute, setEnRoute] = useState(false);

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const otpInputRef = useRef<TextInput>(null);
  const chatOpenRef = useRef(false);
  const locationSubRef = useRef<Location.LocationSubscription | null>(null);

  const applyBooking = useCallback((fresh: Booking) => {
    setBooking(fresh);
    const existingProviderCoords = getProviderLatLng(fresh);
    if (existingProviderCoords) {
      setProviderLiveCoords((prev) => ({
        latitude: existingProviderCoords.latitude,
        longitude: existingProviderCoords.longitude,
        accuracy: prev?.accuracy ?? null,
        updatedAt: (fresh as any)?.providerUpdatedAt || prev?.updatedAt || new Date().toISOString(),
      }));
    }
  }, []);

  const syncBooking = useCallback(async (preferred?: Booking | null) => {
    if (!bookingId || !requestKey || activeRequestKey.current !== requestKey) return;
    if (preferred) {
      if (preferred.id === bookingId && preferred.providerId === user?.id && deniedRequestKey.current !== requestKey) {
        applyBooking(preferred);
      }
      return;
    }

    // Focus, context hydration and polling can run together. One request is
    // sufficient, and late results must never populate a different job.
    if (bookingRequestRef.current?.key === requestKey) return;
    const request = { key: requestKey };
    bookingRequestRef.current = request;
    setBookingLoadState({ key: requestKey, status: "loading" });
    const isCurrent = () => bookingRequestRef.current === request && activeRequestKey.current === requestKey;
    try {
      const res = await api.getBooking(String(bookingId));
      if (!isCurrent()) return;
      const fresh = res.booking as Booking | undefined;
      if (!fresh || fresh.id !== bookingId || fresh.providerId !== user?.id) {
        deniedRequestKey.current = requestKey;
        setBooking(null);
        setBookingLoadState({ key: requestKey, status: "error", error: tr("This job is no longer available.") });
        return;
      }
      deniedRequestKey.current = null;
      applyBooking(fresh);
      setBookingLoadState({ key: requestKey, status: "ready" });
    } catch (error) {
      if (!isCurrent()) return;
      const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : 0;
      if ([401, 403, 404].includes(status)) {
        deniedRequestKey.current = requestKey;
        setBooking(null);
      }
      // Keep a successfully loaded job visible on transient network failures.
      setBookingLoadState({ key: requestKey, status: "error", error: apiErrorToMessage(error, tr("We couldn't load this job. Please try again.")) });
    } finally {
      if (bookingRequestRef.current === request) bookingRequestRef.current = null;
    }
  }, [bookingId, requestKey, user?.id, applyBooking, tr]);

  useEffect(() => {
    const foundBooking = bookings.find((item) => item.id === bookingId);
    if (foundBooking) void syncBooking(foundBooking);
    else if (bookingId) void syncBooking();
  }, [bookings, bookingId, syncBooking]);

  useEffect(() => {
    if (!bookingId) return;
    const tick = () => {
      if (AppState.currentState === "active") void syncBooking();
    };
    if (booking?.status === "in_progress") tick();
    const timer = setInterval(tick, 60_000);
    pollRef.current = timer;
    return () => {
      clearInterval(timer);
      if (pollRef.current === timer) pollRef.current = null;
    };
  }, [bookingId, booking?.status, syncBooking]);

  useFocusEffect(
    useCallback(() => {
      void syncBooking();
      return undefined;
    }, [syncBooking])
  );

  useEffect(() => () => {
    bookingRequestRef.current = null;
  }, []);

  useEffect(() => {
    if (showArriveOtp || showCompleteOtp) {
      setOtpInput("");
      setOtpError("");

      setTimeout(() => {
        otpInputRef.current?.focus();

        if (Platform.OS === "android") {
          Keyboard.dismiss();
        }

        setTimeout(() => otpInputRef.current?.focus(), 150);
      }, 100);
    }
  }, [showArriveOtp, showCompleteOtp]);

  useEffect(() => {
    if (booking?.status === "in_progress" && booking.jobStartedAt) {
      setElapsed(formatBookingElapsed(booking.jobStartedAt!));

      timerRef.current = setInterval(() => {
        setElapsed(formatBookingElapsed(booking.jobStartedAt!));
      }, 250);
    } else {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    }

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [booking?.status, booking?.jobStartedAt]);

  // Scheduled jobs (have scheduledDate/Time set) should only start live GPS
  // sharing once the provider explicitly taps "Go to Customer". Instant jobs
  // and any in-progress job always track.
  const isScheduledJob = !!(booking?.scheduledDate || booking?.scheduledTime);
  const shouldTrackLive =
    booking?.status === "in_progress" ||
    (booking?.status === "accepted" && (!isScheduledJob || enRoute));

  const syncProviderLocationToBackend = async (
    currentBookingId: string,
    coords: LiveCoords
  ) => {
    try {
      await api.updateBookingLiveLocation(currentBookingId, {
        providerLat: coords.latitude,
        providerLng: coords.longitude,
        providerAccuracy: coords.accuracy ?? null,
      });
    } catch {
      // silent fail — retry on next interval
    }
  };

  useEffect(() => {
    let mounted = true;

    const startLiveTracking = async () => {
      if (!shouldTrackLive || !booking?.id || Platform.OS === "web") {
        if (locationSubRef.current) {
          locationSubRef.current.remove();
          locationSubRef.current = null;
        }
        return;
      }

      try {
        const initialResult = await getFastForegroundLocation({
          timeoutMs: 8_000,
          requiredAccuracy: 75,
          freshAccuracy: "highest",
          preferFresh: true,
          rationaleTitle: "Location access needed",
          rationaleBody: "Athoo uses your location while this job is active so the customer can follow your arrival.",
        });
        if (!mounted) return;

        if (initialResult.permission !== "granted" || !initialResult.location) {
          setLocationPermission("denied");
          return;
        }

        setLocationPermission("granted");

        const firstCoords: LiveCoords = {
          latitude: initialResult.location.latitude,
          longitude: initialResult.location.longitude,
          accuracy: initialResult.location.accuracy,
          updatedAt: new Date().toISOString(),
        };

        setProviderLiveCoords(firstCoords);
        setLiveSyncing(true);
        await syncProviderLocationToBackend(booking.id, firstCoords);
        setLiveSyncing(false);

        if (locationSubRef.current) {
          locationSubRef.current.remove();
          locationSubRef.current = null;
        }

        locationSubRef.current = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.BestForNavigation,
            timeInterval: 10000,
            distanceInterval: 10,
          },
          async (position) => {
            const nextCoords: LiveCoords = {
              latitude: position.coords.latitude,
              longitude: position.coords.longitude,
              accuracy: position.coords.accuracy,
              updatedAt: new Date().toISOString(),
            };

            setProviderLiveCoords(nextCoords);
            void cacheForegroundLocation(position);
            setLiveSyncing(true);
            await syncProviderLocationToBackend(booking.id, nextCoords);
            setLiveSyncing(false);
          }
        );
      } catch (e) {
        // silent fail — tracking skipped until next mount
      }
    };

    startLiveTracking();

    return () => {
      mounted = false;
      if (locationSubRef.current) {
        locationSubRef.current.remove();
        locationSubRef.current = null;
      }
    };
  }, [shouldTrackLive, booking?.id]);

  const customerCoords = useMemo(() => {
    if (!booking) return null;
    return getBookingLatLng(booking);
  }, [booking]);

  const providerCoords = useMemo((): LiveCoords | null => {
    if (providerLiveCoords) return providerLiveCoords;
    if (!booking) return null;
    const staticCoords = getProviderLatLng(booking);
    if (!staticCoords) return null;
    return {
      latitude: staticCoords.latitude,
      longitude: staticCoords.longitude,
      accuracy: null,
      updatedAt: undefined,
    };
  }, [providerLiveCoords, booking]);

  const { polyline: roadPolyline, distanceKm: providerDistanceKm, durationMin: routeEtaMin } = useRoadRoute(
    providerCoords?.latitude,
    providerCoords?.longitude,
    customerCoords?.lat,
    customerCoords?.lng,
  );

  const handleOpenLocation = async () => {
    if (!booking) return;

    const coords = getBookingLatLng(booking);
    const address = booking.address?.trim();
    const opened = coords
      ? await openExternalMap({ latitude: coords.lat, longitude: coords.lng, label: address || "Customer Job Location" })
      : address
        ? await openExternalMapSearch(address)
        : false;

    if (!opened) {
      Alert.alert(
        coords || address ? "Unable to Open Maps" : "Location Missing",
        coords || address
          ? "No external map destination is configured for this device."
          : "Customer location is not available for this booking.",
      );
    }
  };

  const handleOpenMyLiveLocation = async () => {
    if (!providerCoords) {
      Alert.alert("Location Unavailable", "Your current live location is not available yet.");
      return;
    }

    await openCoordsInMaps(
      providerCoords.latitude,
      providerCoords.longitude,
      "My Live Location"
    );
  };

  const handleCounter = async () => {
    if (!booking) return;
    const amt = parseInt(counterAmount.replace(/[^0-9]/g, ""), 10);
    if (!amt || amt < 50) {
      Alert.alert("Invalid Amount", "Please enter a valid amount (minimum Rs. 50).");
      return;
    }
    try {
      setIsCountering(true);
      await api.counterBooking(booking.id, amt, counterMessage.trim());
      setShowCounterModal(false);
      setCounterAmount("");
      setCounterMessage("");
      Alert.alert("Counter Sent", "Your counter offer has been sent to the customer.");
    } catch (e: any) {
      Alert.alert("Unable to send offer", apiErrorToMessage(e, "We couldn't send your counter offer. Please try again."));
    } finally {
      setIsCountering(false);
    }
  };

  const handleAccept = () => {
    if (!booking) return;

    Alert.alert("Accept Job", "Accept this booking?", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Accept",
        onPress: async () => {
          try {
            setIsAccepting(true);
            const res = await api.updateBookingStatus(booking.id, "accepted");
            const updated = res.booking as Booking;
            await syncBooking(updated);
            void loadBookings({ silent: true });

            addNotification({
              type: "booking",
              title: "Booking Accepted",
              body: `${
                booking.providerName || user?.name || "Provider"
              } accepted your booking for ${booking.service}.`,
              data: {
                role: "customer",
                bookingId: booking.id,
              },
            });
          } catch (e: any) {
            Alert.alert("Unable to accept", apiErrorToMessage(e, "We couldn't accept this booking. Please try again."));
          } finally {
            setIsAccepting(false);
          }
        },
      },
    ]);
  };

  const handleDecline = () => {
    if (!booking) return;

    Alert.alert("Decline Job", "Decline this booking?", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Decline",
        style: "destructive",
        onPress: async () => {
          try {
            setIsDeclining(true);
            await updateBookingStatus(booking.id, "cancelled");
            router.back();
            void loadBookings({ silent: true });
          } catch (e: any) {
            Alert.alert("Unable to decline", apiErrorToMessage(e, "We couldn't decline this booking. Please try again."));
          } finally {
            setIsDeclining(false);
          }
        },
      },
    ]);
  };

  const handleArrived = async () => {
    if (!booking) return;

    try {
      const locationResult = await getFastForegroundLocation({
        timeoutMs: 10_000,
        requiredAccuracy: 250,
        freshAccuracy: "highest",
        rationaleTitle: "Verify arrival location",
        rationaleBody: "Athoo confirms that you are within 1 km of the customer job pin before starting work.",
      });
      if (!locationResult.location) {
        Alert.alert("Location Required", "Enable precise location and try again near the customer job address.");
        return;
      }
      await api.markProviderArrived(booking.id, {
        latitude: locationResult.location.latitude,
        longitude: locationResult.location.longitude,
        accuracy: locationResult.location.accuracy,
      });
      const res = await api.generateStartPin(booking.id);
      const updated = res.booking as Booking;
      await syncBooking(updated);
      setShowArriveOtp(true);
      void loadBookings({ silent: true });
    } catch (e: any) {
      Alert.alert(
        "Start Code Error",
        apiErrorToMessage(e, "We couldn't prepare the start code for this booking.")
      );
    }
  };

  const handleVerifyArriveOtp = async () => {
    if (!booking) return;

    if (otpInput.length < 4) {
      setOtpError("Enter the 4-digit code from the customer");
      return;
    }

    setIsVerifying(true);
    setOtpError("");

    try {
      const res = await api.verifyStartPin(booking.id, otpInput);
      const updated = res.booking as Booking;

      setBooking(updated);
      setShowArriveOtp(false);
      setOtpInput("");

      await syncBooking(updated);
      void loadBookings({ silent: true });

      addNotification({
        type: "system",
        title: "Job Started",
        body: `${booking.service} has started at your location.`,
        data: {
          role: "customer",
          bookingId: booking.id,
        },
      });
    } catch (e: any) {
      setOtpError(
        apiErrorToMessage(e, "The PIN is incorrect. Ask the customer for the correct code.")
      );
    } finally {
      setIsVerifying(false);
    }
  };

  const handleRequestComplete = async () => {
    if (!booking) return;

    setIsGenCompletePin(true);

    try {
      const res = await api.generateCompletePin(booking.id);
      const updated = res.booking as Booking;

      setBooking(updated);
      await syncBooking(updated);
      void loadBookings({ silent: true });

      setOtpInput("");
      setOtpError("");
      setShowCompleteOtp(true);
    } catch {
      Alert.alert("Error", "Failed to generate completion PIN");
    } finally {
      setIsGenCompletePin(false);
    }
  };

  const handleVerifyCompleteOtp = async () => {
    if (!booking) return;

    if (otpInput.length < 4) {
      setOtpError("Enter the 4-digit code from the customer");
      return;
    }

    setIsVerifying(true);
    setOtpError("");

    try {
      const res = await api.verifyCompletePin(booking.id, otpInput);
      const updated = res.booking as Booking;

      setBooking(updated);
      setShowCompleteOtp(false);
      setOtpInput("");

      await syncBooking(updated);
      void loadBookings({ silent: true });

      addNotification({
        type: "success",
        title: "Job Completed",
        body: `${booking.service} has been completed successfully.`,
        data: {
          role: "customer",
          bookingId: booking.id,
        },
      });
    } catch (e: any) {
      setOtpError(
        apiErrorToMessage(e, "The PIN is incorrect. Ask the customer for the correct code.")
      );
    } finally {
      setIsVerifying(false);
    }
  };

  const handleMarkReceived = async () => {
    if (!booking) return;
    setIsMarkingReceived(true);
    try {
      const res = await api.markBookingReceived(booking.id);
      const updated = res.booking as Booking;
      setBooking(updated);
      setShowInvoiceModal(false);
      void loadBookings({ silent: true });
      addNotification({
        type: "success",
        title: "Cash Received",
        body: `You've confirmed receiving Rs. ${(booking.price || 0) + VISIT_CHARGE} for ${booking.service}.`,
        data: { role: "provider", bookingId: booking.id },
      });
    } catch (e: any) {
      Alert.alert("Unable to update payment", apiErrorToMessage(e, "We couldn't mark the payment as received. Please try again."));
    } finally {
      setIsMarkingReceived(false);
    }
  };

  const handleChat = async () => {
    if (!user || !booking || chatOpenRef.current) return;

    chatOpenRef.current = true;
    setOpeningChat(true);
    try {
      const chat = await getOrCreateChat(
        user.id,
        user.name,
        booking.customerId,
        booking.customerName,
        booking.id,
        booking.service,
      );

      router.push({
        pathname: "/(provider)/chat-room",
        params: {
          chatId: chat.id,
          otherUserId: booking.customerId,
          otherUserName: booking.customerName,
          otherUserImage: booking.customerProfileImage || undefined,
          otherUserColor: booking.customerProfileColor || undefined,
        },
      });
    } catch (error) {
      Alert.alert(
        "Chat unavailable",
        apiErrorToMessage(
          error,
          "We couldn't open this conversation. Please try again.",
        ),
      );
    } finally {
      chatOpenRef.current = false;
      setOpeningChat(false);
    }
  };

  const handleCall = async () => {
    if (!booking || !user) return;

    await startOutgoingCall(
      booking.customerId,
      booking.customerName,
      booking.service,
      theme.colors.secondary,
      booking.customerProfileImage || undefined,
    );
  };

  if (!booking) {
    const loadState = bookingLoadState?.key === requestKey ? bookingLoadState : null;
    const loading = Boolean(requestKey) && (!loadState || loadState.status === "loading");
    return (
      <View style={[styles.container, { paddingTop: topPad }]}>
        <View style={styles.header}>
          <Pressable style={styles.backBtn} onPress={() => router.back()} accessibilityRole="button" accessibilityLabel={tr("Go back")} hitSlop={6}>
            <Icon name={isUrdu ? "arrow-right" : "arrow-left"} size={20} color={theme.colors.text} />
          </Pressable>
          <Text style={styles.title} accessibilityRole="header">{tr("Job Details")}</Text>
        </View>
        {loading ? (
          <View style={styles.detailSkeleton} accessibilityRole="progressbar" accessibilityLabel={tr("Loading job details")}>
            <View style={styles.card}>
              <Skeleton width="66%" height={22} />
              <Skeleton width="44%" height={14} style={{ marginTop: 12 }} />
              <Skeleton height={94} style={{ marginTop: 20 }} />
            </View>
            <Skeleton height={116} radius={14} />
            <Skeleton height={72} radius={14} />
            <Text style={[styles.loadingText, { textAlign: "center" }]}>{tr("Loading job details…")}</Text>
          </View>
        ) : (
          <View style={styles.notFound} accessibilityRole="alert">
            <Icon name="alert-circle" size={36} color={theme.colors.danger} />
            <Text style={styles.unavailableTitle}>{tr("Job unavailable")}</Text>
            <Text style={styles.unavailableText}>{loadState?.error || tr("This job could not be found or loaded.")}</Text>
            {requestKey ? <Button title={tr("Retry")} onPress={() => void syncBooking()} fullWidth testID="provider-job-detail-retry" /> : null}
            <Button title={tr("Go back")} onPress={() => router.back()} variant="ghost" fullWidth />
          </View>
        )}
      </View>
    );
  }

  const STATUS_CONFIG = {
    pending: { label: "Pending", color: theme.colors.warning, bg: theme.colors.warningSoft },
    accepted: { label: "Accepted", color: theme.colors.info, bg: theme.colors.infoSoft },
    in_progress: { label: "In Progress", color: theme.colors.accent, bg: theme.colors.accentSoft },
    completed: { label: "Completed", color: theme.colors.success, bg: theme.colors.successSoft },
    cancelled: { label: "Cancelled", color: theme.colors.danger, bg: theme.colors.dangerSoft },
  } as const;

  const status =
    STATUS_CONFIG[booking.status as keyof typeof STATUS_CONFIG] ||
    STATUS_CONFIG.pending;

  const VISIT_CHARGE = (booking as any).visitCharge ?? 0;
  const rawHourlyRate = (booking as any).ratePerHour ?? user?.ratePerHour ?? null;
  const hasHourlyRate = typeof rawHourlyRate === "number" && rawHourlyRate > 0;
  const hourlyRate = hasHourlyRate ? rawHourlyRate : 0;
  const jobStarted = booking.jobStartedAt ? new Date(booking.jobStartedAt) : null;
  const elapsedMinutes = jobStarted
    ? Math.ceil((Date.now() - jobStarted.getTime()) / 60000)
    : 0;
  const timeCharge = hasHourlyRate ? Math.round((elapsedMinutes / 60) * hourlyRate) : 0;
  const totalAmount = VISIT_CHARGE + timeCharge;
  const hasLocation = !!getBookingLatLng(booking) || !!booking.address?.trim();

  return (
    <View style={{ flex: 1 }}>
      <View style={[styles.container, { paddingTop: topPad }]}>
        <View style={styles.header}>
          <Pressable style={styles.backBtn} onPress={() => router.back()}>
            <Icon name="arrow-left" size={20} color={theme.colors.text} />
          </Pressable>

          <Text style={styles.title}>Job Details</Text>

          <Pressable
            style={styles.backBtn}
            onPress={() =>
              shareBookingInvoice(booking as any, { role: "provider", onState: setSharingPdf })
            }
            disabled={sharingPdf}
          >
            <Icon name={sharingPdf ? "loader" : "share-2"} size={18} color={theme.colors.primary} />
          </Pressable>

          <View style={[styles.statusBadge, { backgroundColor: status.bg }]}>
            <Text style={[styles.statusText, { color: status.color }]}>
              {status.label}
            </Text>
          </View>
        </View>

        <View style={{ paddingHorizontal: 18, paddingTop: 12 }}>
          <BookingProgress
            compact
            activeIndex={Math.max(0, ["pending", "accepted", "in_progress", "completed"].indexOf(booking.status))}
            steps={[
              { key: "pending", label: "Request", icon: "inbox" },
              { key: "accepted", label: "Accepted", icon: "check-circle" },
              { key: "in_progress", label: "Working", icon: "tool" },
              { key: "completed", label: "Complete", icon: "flag" },
            ]}
            testID="provider-job-progress"
          />
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 60 }]}
          keyboardShouldPersistTaps="handled"
        >
          <ProviderJobChecklist status={booking.status} />

          {booking.status === "completed" ? (
            <ProviderCompletionSummary
              amount={Number(booking.price || 0) + Number((booking as any).visitCharge || 0)}
              paymentStatus={(booking as any).paymentStatus}
              rating={(booking as any).rating}
            />
          ) : null}

          <View style={styles.card}>
            <View style={styles.serviceRow}>
              <View style={styles.serviceIcon}>
                <Icon
                  name={booking.serviceIcon as any}
                  size={24}
                  color={theme.colors.secondary}
                />
              </View>

              <View style={{ flex: 1 }}>
                <Text style={styles.serviceName}>{booking.service}</Text>
                <Text style={styles.bookingId}>
                  Job #{booking.id.slice(-6).toUpperCase()}
                </Text>
              </View>

              {booking.status !== "pending" &&
              booking.status !== "completed" &&
              booking.status !== "cancelled" ? (
                <Pressable
                  style={[styles.chatBtn, openingChat && { opacity: 0.65 }]}
                  onPress={handleChat}
                  disabled={openingChat}
                  accessibilityRole="button"
                  accessibilityLabel="Message customer"
                >
                  {openingChat ? (
                    <ActivityIndicator size="small" color={theme.colors.secondary} />
                  ) : (
                    <Icon name="message-circle" size={18} color={theme.colors.secondary} />
                  )}
                </Pressable>
              ) : null}
            </View>
          </View>

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Customer</Text>

            <View style={styles.customerRow}>
              {booking.customerProfileImage ? (
                <PrivateImage
                  objectPath={booking.customerProfileImage}
                  style={styles.custAvatar}
                  resizeMode="cover"
                  accessibilityLabel={`${booking.customerName} profile photo`}
                />
              ) : (
                <View
                  style={[
                    styles.custAvatar,
                    {
                      backgroundColor:
                        (booking.customerProfileColor || theme.colors.primary) + "18",
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.custAvatarTxt,
                      {
                        color:
                          booking.customerProfileColor || theme.colors.primary,
                      },
                    ]}
                  >
                    {booking.customerName
                      .split(" ")
                      .map((n) => n[0])
                      .join("")
                      .toUpperCase()
                      .slice(0, 2)}
                  </Text>
                </View>
              )}

              <View style={{ flex: 1 }}>
                <Text style={styles.custName}>{booking.customerName}</Text>
                <Text style={styles.custPhone}>via in-app chat & call</Text>
              </View>

              {booking.status !== "pending" &&
              booking.status !== "completed" &&
              booking.status !== "cancelled" ? (
                <Pressable style={styles.callBtn} onPress={handleCall}>
                  <Icon name="phone" size={16} color={theme.colors.success} />
                </Pressable>
              ) : null}
            </View>
          </View>

          {shouldTrackLive && (
            <View style={styles.card}>
              <View style={styles.liveHeader}>
                <Text style={styles.cardTitle}>Live Tracking</Text>
                <View style={styles.liveBadge}>
                  <View style={[styles.liveBadgeDot, {
                    backgroundColor: locationPermission === "granted" ? theme.colors.success : theme.colors.warning,
                  }]} />
                  <Text style={styles.liveBadgeText}>
                    {locationPermission === "granted" ? (liveSyncing ? "Syncing…" : "Sharing") :
                     locationPermission === "denied" ? "Permission needed" : "Waiting"}
                  </Text>
                </View>
              </View>

              {/* OpenStreetMap live preview — job site, provider location, and road route. */}
              {customerCoords ? (
                <OpenStreetMapPreview
                  height={260}
                  markers={[
                    {
                      id: "job-site",
                      latitude: customerCoords.lat,
                      longitude: customerCoords.lng,
                      kind: "job",
                      label: booking.address || "Customer address",
                    },
                    ...(providerCoords ? [{
                      id: "provider-location",
                      latitude: providerCoords.latitude,
                      longitude: providerCoords.longitude,
                      kind: "provider" as const,
                      label: "Your live GPS",
                    }] : []),
                  ]}
                  polyline={roadPolyline}
                />
              ) : null}

              {providerCoords && customerCoords && roadPolyline.length < 2 ? (
                <Text style={[styles.liveInfoLabel, { marginBottom: 8 }]}>Road route unavailable</Text>
              ) : null}
              {/* Compact stats row */}
              <View style={styles.liveInfoRow}>
                <View style={styles.liveInfoBox}>
                  <Text style={styles.liveInfoLabel}>Road distance</Text>
                  <Text style={styles.liveInfoValue}>
                    {providerDistanceKm != null ? `${providerDistanceKm.toFixed(1)} km` : "--"}
                  </Text>
                </View>
                <View style={styles.liveInfoBox}>
                  <Text style={styles.liveInfoLabel}>ETA</Text>
                  <Text style={styles.liveInfoValue}>
                    {routeEtaMin != null ? `~${Math.round(routeEtaMin)} min` : "--"}
                  </Text>
                </View>
                <View style={styles.liveInfoBox}>
                  <Text style={styles.liveInfoLabel}>Last sync</Text>
                  <Text style={styles.liveInfoValue}>
                    {formatLastUpdated(providerCoords?.updatedAt)}
                  </Text>
                </View>
                <View style={styles.liveInfoBox}>
                  <Text style={styles.liveInfoLabel}>Accuracy</Text>
                  <Text style={styles.liveInfoValue}>
                    {providerCoords?.accuracy != null ? `${Math.round(providerCoords.accuracy)} m` : "--"}
                  </Text>
                </View>
              </View>

              <View style={styles.liveActionRow}>
                <Pressable style={styles.liveActionBtn} onPress={handleOpenMyLiveLocation}>
                  <Icon name="navigation" size={15} color={theme.colors.primary} />
                  <Text style={styles.liveActionText}>My Location</Text>
                </Pressable>
                <Pressable style={styles.liveActionBtn} onPress={handleOpenLocation}>
                  <Icon name="map-pin" size={15} color={theme.colors.primary} />
                  <Text style={styles.liveActionText}>Job Site</Text>
                </Pressable>
              </View>
            </View>
          )}

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Job Info</Text>

            <View style={styles.infoList}>
              <View style={styles.infoRow}>
                <Icon name="calendar" size={15} color={theme.colors.secondary} />
                <Text style={styles.infoLabel}>Date</Text>
                <Text style={styles.infoVal}>{booking.scheduledDate}</Text>
              </View>

              <View style={styles.infoRow}>
                <Icon name="clock" size={15} color={theme.colors.secondary} />
                <Text style={styles.infoLabel}>Time</Text>
                <Text style={styles.infoVal}>{booking.scheduledTime}</Text>
              </View>

              <View style={styles.infoRow}>
                <Icon name="map-pin" size={15} color={theme.colors.secondary} />
                <Text style={styles.infoLabel}>Address</Text>
                <Text style={styles.infoVal} numberOfLines={2}>
                  {booking.address}
                </Text>
              </View>

              {booking.price ? (
                <View style={styles.infoRow}>
                  <Icon name="tag" size={15} color={theme.colors.secondary} />
                  <Text style={styles.infoLabel}>Price</Text>
                  <Text style={styles.infoVal}>Rs. {booking.price}</Text>
                </View>
              ) : null}

              <View style={styles.infoRow}>
                <Icon name="home" size={15} color={theme.colors.secondary} />
                <Text style={styles.infoLabel}>Visit Charge</Text>
                <Text style={[styles.infoVal, { color: theme.colors.primary, fontWeight: "700" }]}>Rs. {VISIT_CHARGE}</Text>
              </View>

              {providerDistanceKm != null ? (
                <View style={styles.infoRow}>
                  <Icon name="navigation" size={15} color={theme.colors.warning} />
                  <Text style={styles.infoLabel}>Distance</Text>
                  <Text style={[styles.infoVal, { color: theme.colors.warning, fontWeight: "700" }]}>{providerDistanceKm.toFixed(1)} km away</Text>
                </View>
              ) : null}

              <View style={{ gap: 8, paddingVertical: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Icon name="file-text" size={15} color={theme.colors.secondary} />
                  <Text style={styles.infoLabel}>Job description</Text>
                </View>
                <Text selectable numberOfLines={expandedDescriptionId === booking.id ? undefined : 4}
                  style={{ color: theme.colors.text, fontSize: 14, lineHeight: 21 }}>
                  {booking.description || "No additional details provided."}
                </Text>
                {booking.description && (
                  <Pressable accessibilityRole="button" accessibilityState={{ expanded: expandedDescriptionId === booking.id }}
                    style={{ minHeight: 44, alignSelf: "flex-start", justifyContent: "center" }}
                    onPress={() => setExpandedDescriptionId(previous => previous === booking.id ? null : booking.id)}>
                    <Text style={{ color: theme.colors.primary, fontWeight: "700" }}>
                      {expandedDescriptionId === booking.id ? "Show less" : "Read full description"}
                    </Text>
                  </Pressable>
                )}
              </View>
            </View>

            {hasLocation ? (
              <Pressable style={styles.locationBtn} onPress={handleOpenLocation}>
                <Icon name="navigation" size={16} color={theme.colors.primary} />
                <Text style={styles.locationBtnText}>Open Customer Location</Text>
              </Pressable>
            ) : null}

            {booking.videoUrl ? (
              <View style={{ marginTop: 14 }}>
                <View style={styles.photoLabelRow}>
                  <Icon name="video" size={15} color={theme.colors.secondary} />
                  <Text style={styles.photoLabel}>Customer&apos;s Video</Text>
                </View>
                <VideoPlayer uri={booking.videoUrl} />
              </View>
            ) : null}

            {booking.attachment ? (
              <View style={{ marginTop: 14 }}>
                <View style={styles.photoLabelRow}>
                  <Icon name="image" size={15} color={theme.colors.secondary} />
                  <Text style={styles.photoLabel}>Customer&apos;s Photo</Text>
                </View>

                <PrivateImage
                  objectPath={
                    booking.attachment.startsWith("/objects/") ||
                    booking.attachment.startsWith("data:") ||
                    booking.attachment.startsWith("http")
                      ? booking.attachment
                      : `data:image/jpeg;base64,${booking.attachment}`
                  }
                  style={styles.attachmentImage}
                  resizeMode="cover"
                  accessibilityLabel="Customer booking attachment"
                />
              </View>
            ) : null}
          </View>

          {booking.status === "in_progress" ? (
            <View style={styles.timerCard}>
              <View style={styles.timerHeader}>
                <View style={styles.timerLiveDot} />
                <Text style={styles.timerLiveText}>LIVE TIMER</Text>
              </View>

              <Text style={styles.timerDisplay}>{elapsed}</Text>

              <View style={styles.billingRow}>
                <View style={styles.billingItem}>
                  <Text style={styles.billingLabel}>Visit</Text>
                  <Text
                    style={[styles.billingVal, { color: theme.colors.secondary }]}
                  >
                    Rs. {VISIT_CHARGE}
                  </Text>
                </View>

                <View style={styles.billingDivider} />

                <View style={styles.billingItem}>
                  <Text style={styles.billingLabel}>Time ({elapsedMinutes}m)</Text>
                  {hasHourlyRate ? (
                    <Text style={[styles.billingVal, { color: theme.colors.primary }]}>
                      Rs. {timeCharge}
                    </Text>
                  ) : (
                    <Text style={[styles.billingVal, { color: theme.colors.danger, fontSize: 13 }]}>
                      —
                    </Text>
                  )}
                </View>

                <View style={styles.billingDivider} />

                <View style={styles.billingItem}>
                  <Text
                    style={[styles.billingVal, { color: theme.colors.success, fontSize: 18 }]}
                  >
                    Rs. {totalAmount}
                  </Text>
                  <Text style={styles.billingLabel}>Total</Text>
                </View>
              </View>
              {!hasHourlyRate ? (
                <Text style={styles.rateMissingNote}>
                  Your hourly rate isn&apos;t set, so time charges can&apos;t be calculated. Please contact Athoo admin to set your hourly rate.
                </Text>
              ) : null}
            </View>
          ) : null}

          {booking.status === "pending" ? (
            <View style={{ gap: 10 }}>
              <View style={styles.actionRowWrap}>
                <Button
                  title={isDeclining ? "..." : "Decline"}
                  variant="outline"
                  onPress={handleDecline}
                  disabled={isAccepting || isDeclining || isCountering}
                  style={{ flex: 1 }}
                />
                <Button
                  title="Counter"
                  variant="outline"
                  onPress={() => {
                    setCounterAmount(String(booking.price ?? ""));
                    setCounterMessage("");
                    setShowCounterModal(true);
                  }}
                  disabled={isAccepting || isDeclining || isCountering}
                  style={{ flex: 1, borderColor: theme.colors.warning }}
                />
                <Button
                  title={isAccepting ? "..." : "Accept"}
                  onPress={handleAccept}
                  disabled={isAccepting || isDeclining || isCountering}
                  style={{ flex: 1 }}
                />
              </View>
            </View>
          ) : null}

          {booking.status === "accepted" ? (
            <View style={styles.arrivedSection}>
              {/* For scheduled jobs, show a "Go to Customer" button first */}
              {isScheduledJob && !enRoute && (
                <View style={{ marginBottom: 12 }}>
                  <View style={[styles.otpInfo, { backgroundColor: theme.colors.premiumSoft, borderColor: theme.colors.warningSoft }]}>
                    <Icon name="clock" size={16} color={theme.colors.secondary} />
                    <Text style={[styles.otpInfoText, { color: theme.colors.secondaryPressed }]}>
                      Scheduled job — tap below when you're heading to the customer.
                      Live tracking will start only then.
                    </Text>
                  </View>
                  <Button
                    title="Go to Customer"
                    onPress={() => setEnRoute(true)}
                    fullWidth
                    variant="secondary"
                  />
                </View>
              )}

              {(!isScheduledJob || enRoute) && (
                <>
                  <View style={styles.otpInfo}>
                    <Icon name="shield" size={16} color={theme.colors.primary} />
                    <Text style={styles.otpInfoText}>
                      Ask the customer for their 4-digit start code, then enter it to
                      begin the job.
                    </Text>
                  </View>
                  <Button
                    title={isAccepting ? "Please wait..." : "I've Arrived – Enter Start Code"}
                    onPress={handleArrived}
                    disabled={isAccepting}
                    fullWidth
                  />
                </>
              )}
            </View>
          ) : null}

          {booking.status === "in_progress" ? (
            <View style={styles.arrivedSection}>
              <View style={styles.otpInfo}>
                <Icon name="shield" size={16} color={theme.colors.success} />
                <Text style={[styles.otpInfoText, { color: theme.colors.success }]}>
                  Job in progress. When done, get the completion code from the
                  customer.
                </Text>
              </View>

              <Button
                title={
                  isGenCompletePin
                    ? "Please wait..."
                    : "Job Done – Enter Completion Code"
                }
                onPress={handleRequestComplete}
                disabled={isGenCompletePin}
                fullWidth
              />
            </View>
          ) : null}

          {booking.status === "completed" ? (
            <View style={styles.completedBox}>
              <Icon name="check-circle" size={32} color={theme.colors.success} style={{ alignSelf: "center" } as any} />
              <Text style={styles.completedTitle}>Job Completed!</Text>
              <Text style={styles.completedText}>Great work! This job has been marked as complete.</Text>

              <View style={styles.invoiceSummaryRow}>
                <View style={styles.invoiceSummaryItem}>
                  <Text style={styles.invoiceSummaryLabel}>Service Charge</Text>
                  <Text style={styles.invoiceSummaryValue}>Rs. {(booking.price || 0).toLocaleString()}</Text>
                </View>
                <View style={styles.invoiceSummaryItem}>
                  <Text style={styles.invoiceSummaryLabel}>Visit Charge</Text>
                  <Text style={styles.invoiceSummaryValue}>Rs. {VISIT_CHARGE}</Text>
                </View>
                <View style={[styles.invoiceSummaryItem, styles.invoiceTotalItem]}>
                  <Text style={styles.invoiceTotalLabel}>Total to Collect</Text>
                  <Text style={styles.invoiceTotalValue}>Rs. {((booking.price || 0) + VISIT_CHARGE).toLocaleString()}</Text>
                </View>
              </View>

              {booking.paymentStatus === "received" ? (
                <View style={styles.paymentConfirmedBadge}>
                  <Icon name="check-circle" size={16} color={theme.colors.success} />
                  <Text style={styles.paymentConfirmedText}>Cash Received ✓</Text>
                </View>
              ) : (
                <Button
                  title={isMarkingReceived ? "Confirming..." : "Mark Cash as Received"}
                  onPress={handleMarkReceived}
                  loading={isMarkingReceived}
                  fullWidth
                  style={{ marginTop: 4 }}
                />
              )}

              <Button
                title="View Full Invoice"
                onPress={() => setShowInvoiceModal(true)}
                variant="outline"
                fullWidth
                style={{ marginTop: 4 }}
              />
            </View>
          ) : null}
        </ScrollView>

        {/* ── Invoice / Job Summary Modal ── */}
        <Modal visible={showInvoiceModal} animationType="slide" transparent onRequestClose={() => setShowInvoiceModal(false)}>
          <View style={styles.modalOverlay}>
            <View style={[styles.modalBox, { maxHeight: "85%" }]}>
              <View style={styles.modalHeader}>
                <View style={[styles.modalIcon, { backgroundColor: theme.colors.successSoft }]}>
                  <Icon name="file-text" size={22} color={theme.colors.success} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.modalTitle}>Job Invoice</Text>
                  <Text style={styles.modalSubtitle}>{booking?.service} · {booking?.scheduledDate}</Text>
                </View>
                <Pressable onPress={() => setShowInvoiceModal(false)}>
                  <Icon name="x" size={22} color={theme.colors.text} />
                </Pressable>
              </View>

              <View style={{ gap: 8 }}>
                <View style={styles.invoiceModalRow}>
                  <Text style={styles.invoiceModalLabel}>Customer</Text>
                  <Text style={styles.invoiceModalValue}>{booking?.customerName}</Text>
                </View>
                <View style={styles.invoiceModalRow}>
                  <Text style={styles.invoiceModalLabel}>Phone</Text>
                  <Text style={styles.invoiceModalValue}>{booking?.customerPhone}</Text>
                </View>
                <View style={styles.invoiceModalRow}>
                  <Text style={styles.invoiceModalLabel}>Address</Text>
                  <Text style={[styles.invoiceModalValue, { flex: 1, textAlign: "right" }]}>{booking?.address}</Text>
                </View>
                <View style={styles.invoiceModalRow}>
                  <Text style={styles.invoiceModalLabel}>Scheduled</Text>
                  <Text style={styles.invoiceModalValue}>{booking?.scheduledDate} at {booking?.scheduledTime}</Text>
                </View>
                <View style={[styles.invoiceModalRow, { marginTop: 4, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 8 }]}>
                  <Text style={styles.invoiceModalLabel}>Service Charge</Text>
                  <Text style={styles.invoiceModalValue}>Rs. {(booking?.price || 0).toLocaleString()}</Text>
                </View>
                <View style={styles.invoiceModalRow}>
                  <Text style={styles.invoiceModalLabel}>Visit Charge</Text>
                  <Text style={styles.invoiceModalValue}>Rs. {VISIT_CHARGE}</Text>
                </View>
                {Number(booking?.customerDiscountAmount || 0) > 0 && (
                  <View style={styles.invoiceModalRow}>
                    <Text style={styles.invoiceModalLabel}>Customer promo</Text>
                    <Text style={styles.invoiceModalValue}>− Rs. {booking?.customerDiscountAmount?.toLocaleString()}</Text>
                  </View>
                )}
                <View style={[styles.invoiceModalRow, { borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 8, marginTop: 4 }]}>
                  <Text style={[styles.invoiceModalLabel, { fontWeight: "800", fontSize: 15 }]}>Customer Bill</Text>
                  <Text style={[styles.invoiceModalValue, { fontWeight: "900", fontSize: 17, color: theme.colors.primary }]}>
                    Rs. {Math.max(0, (booking?.price || 0) + VISIT_CHARGE - (booking?.customerDiscountAmount || 0)).toLocaleString()}
                  </Text>
                </View>
                <View style={styles.invoiceModalRow}>
                  <Text style={styles.invoiceModalLabel}>{booking?.commissionDiscountAmount ? "Athoo Commission After Discount" : "Athoo Commission"}</Text>
                  <Text style={[styles.invoiceModalValue, { color: theme.colors.danger }]}>- Rs. {booking?.commissionAmount || 0}</Text>
                </View>
                {Number(booking?.commissionDiscountAmount || 0) > 0 && (
                  <View style={styles.invoiceModalRow}>
                    <Text style={styles.invoiceModalLabel}>Commission savings · کمیشن میں بچت</Text>
                    <Text style={[styles.invoiceModalValue, { color: theme.colors.success }]}>
                      Rs. {booking?.commissionDiscountAmount?.toLocaleString()}
                    </Text>
                  </View>
                )}
                <View style={styles.invoiceModalRow}>
                  <Text style={[styles.invoiceModalLabel, { fontWeight: "700" }]}>Your Earnings</Text>
                  <Text style={[styles.invoiceModalValue, { fontWeight: "800", color: theme.colors.success }]}>
                    Rs. {(booking?.providerAmount ?? ((booking?.price || 0) + VISIT_CHARGE - (booking?.commissionAmount || 0))).toLocaleString()}
                  </Text>
                </View>
              </View>

              <View style={{ marginTop: 16, gap: 8 }}>
                {booking?.paymentStatus === "received" ? (
                  <View style={[styles.paymentConfirmedBadge, { marginTop: 0 }]}>
                    <Icon name="check-circle" size={16} color={theme.colors.success} />
                    <Text style={styles.paymentConfirmedText}>Cash Confirmed as Received</Text>
                  </View>
                ) : (
                  <Button
                    title={isMarkingReceived ? "Confirming..." : "Mark Cash as Received"}
                    onPress={handleMarkReceived}
                    loading={isMarkingReceived}
                    fullWidth
                  />
                )}
                <Button title="Close" onPress={() => setShowInvoiceModal(false)} variant="outline" fullWidth />
              </View>
            </View>
          </View>
        </Modal>

        {/* ── Counter Offer Modal ── */}
        <Modal visible={showCounterModal} animationType="slide" transparent onRequestClose={() => setShowCounterModal(false)}>
          <View style={styles.modalOverlay}>
            <View style={[styles.modalBox, { maxHeight: "75%" }]}>
              <View style={styles.modalHeader}>
                <View style={[styles.modalIcon, { backgroundColor: theme.colors.warningSoft }]}>
                  <Icon name="dollar-sign" size={22} color={theme.colors.warning} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.modalTitle}>Counter Offer</Text>
                  <Text style={styles.modalSubtitle}>Customer offered Rs. {booking?.price ?? "—"}</Text>
                </View>
                <Pressable onPress={() => setShowCounterModal(false)}>
                  <Icon name="x" size={22} color={theme.colors.text} />
                </Pressable>
              </View>

              <Text style={{ fontSize: 13, color: theme.colors.textMuted, marginBottom: 4 }}>Your price (Rs.)</Text>
              <TextInput
                style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, color: theme.colors.text, backgroundColor: theme.colors.background }}
                value={counterAmount}
                onChangeText={setCounterAmount}
                keyboardType="numeric"
                placeholder="Enter your price"
                placeholderTextColor={theme.colors.textMuted}
              />

              <Text style={{ fontSize: 13, color: theme.colors.textMuted, marginBottom: 4, marginTop: 12 }}>Message (optional)</Text>
              <TextInput
                style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, fontSize: 14, color: theme.colors.text, backgroundColor: theme.colors.background, minHeight: 72, textAlignVertical: "top" }}
                value={counterMessage}
                onChangeText={setCounterMessage}
                placeholder="E.g. Parts cost extra, materials included…"
                placeholderTextColor={theme.colors.textMuted}
                multiline
                numberOfLines={3}
              />

              <View style={{ marginTop: 16, gap: 8 }}>
                <Button
                  title={isCountering ? "Sending..." : "Send Counter Offer"}
                  onPress={handleCounter}
                  loading={isCountering}
                  fullWidth
                />
                <Button title="Cancel" onPress={() => setShowCounterModal(false)} variant="outline" fullWidth />
              </View>
            </View>
          </View>
        </Modal>

        <Modal
          visible={showArriveOtp || showCompleteOtp}
          animationType="slide"
          transparent
          statusBarTranslucent
          onRequestClose={() => {
            setShowArriveOtp(false);
            setShowCompleteOtp(false);
            setOtpInput("");
            setOtpError("");
          }}
        >
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === "ios" ? "padding" : "height"}
            keyboardVerticalOffset={Platform.OS === "ios" ? topPad : 0}
          >
            <View style={styles.modalOverlay}>
              <View style={styles.modalBox}>
                <View style={styles.modalHeader}>
                  <View style={styles.modalIcon}>
                    <Icon
                      name="shield"
                      size={24}
                      color={showArriveOtp ? theme.colors.primary : theme.colors.success}
                    />
                  </View>

                  <View style={{ flex: 1 }}>
                    <Text style={styles.modalTitle}>
                      {showArriveOtp ? "Start Job Code" : "Complete Job Code"}
                    </Text>
                    <Text style={styles.modalSubtitle}>
                      {showArriveOtp
                        ? "Enter the 4-digit start code from the customer."
                        : "Enter the 4-digit completion code from the customer."}
                    </Text>
                  </View>

                  <Pressable
                    onPress={() => {
                      setShowArriveOtp(false);
                      setShowCompleteOtp(false);
                      setOtpInput("");
                      setOtpError("");
                    }}
                  >
                    <Icon name="x" size={22} color={theme.colors.text} />
                  </Pressable>
                </View>

                <Pressable onPress={() => otpInputRef.current?.focus()}>
                  <View style={styles.otpInputRow}>
                    {[0, 1, 2, 3].map((i) => (
                      <View
                        key={i}
                        style={[
                          styles.otpBox,
                          otpInput.length > i && styles.otpBoxFilled,
                          otpInput.length === i && styles.otpBoxActive,
                        ]}
                      >
                        <Text style={styles.otpBoxText}>
                          {otpInput[i] ? "●" : ""}
                        </Text>
                      </View>
                    ))}
                  </View>
                </Pressable>

                <TextInput
                  ref={otpInputRef}
                  style={styles.hiddenInput}
                  value={otpInput}
                  onChangeText={(v) => {
                    setOtpInput(v.replace(/\D/g, "").slice(0, 4));
                    setOtpError("");
                  }}
                  keyboardType="number-pad"
                  maxLength={4}
                  autoFocus
                  showSoftInputOnFocus
                  textContentType="oneTimeCode"
                  autoComplete="sms-otp"
                  returnKeyType="done"
                  onSubmitEditing={
                    showArriveOtp
                      ? handleVerifyArriveOtp
                      : handleVerifyCompleteOtp
                  }
                  caretHidden
                />

                {otpError ? <Text style={styles.otpError}>{otpError}</Text> : null}

                <Button
                  title={
                    isVerifying
                      ? "Verifying..."
                      : showArriveOtp
                      ? "Start Job"
                      : "Complete Job"
                  }
                  onPress={
                    showArriveOtp
                      ? handleVerifyArriveOtp
                      : handleVerifyCompleteOtp
                  }
                  fullWidth
                  style={{ marginTop: 8 }}
                />
              </View>
            </View>
          </KeyboardAvoidingView>
        </Modal>
      </View>
    </View>
  );
}

const createStyles = (theme: AthooTheme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },

  notFound: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
    gap: 12,
    width: "100%",
    maxWidth: 420,
    alignSelf: "center",
  },
  detailSkeleton: { padding: 16, gap: 12, width: "100%", maxWidth: 760, alignSelf: "center" },
  unavailableTitle: { fontSize: 18, fontWeight: "800", color: theme.colors.text, textAlign: "center" },
  unavailableText: { fontSize: 14, lineHeight: 21, color: theme.colors.textSecondary, textAlign: "center" },

  loadingText: {
    fontSize: 15,
    color: theme.colors.textSecondary,
    fontWeight: "600",
  },

  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 12,
    backgroundColor: theme.colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },

  backBtn: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: theme.colors.background,
    alignItems: "center",
    justifyContent: "center",
  },

  title: {
    fontSize: 18,
    fontWeight: "800",
    color: theme.colors.text,
    flex: 1,
  },

  statusBadge: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 20,
  },

  statusText: {
    fontSize: 11,
    fontWeight: "700",
  },

  scroll: { flex: 1 },

  content: {
    padding: 16,
    gap: 12,
    paddingBottom: 60,
  },

  card: {
    backgroundColor: theme.colors.surface,
    borderRadius: 14,
    padding: 14,
    shadowColor: theme.colors.shadow,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 8,
    elevation: 1,
    gap: 10,
  },

  serviceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },

  serviceIcon: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: theme.colors.secondary + "20",
    alignItems: "center",
    justifyContent: "center",
  },

  serviceName: {
    fontSize: 17,
    fontWeight: "800",
    color: theme.colors.text,
  },

  bookingId: {
    fontSize: 12,
    color: theme.colors.textSecondary,
  },

  chatBtn: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: theme.colors.secondary + "15",
    alignItems: "center",
    justifyContent: "center",
  },

  callBtn: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: theme.colors.successSoft,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: theme.colors.successSoft,
  },

  cardTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: theme.colors.text,
  },

  customerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },

  custAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: theme.colors.border,
    overflow: "hidden",
  },

  custAvatarTxt: {
    fontSize: 14,
    fontWeight: "700",
    color: theme.colors.primary,
  },

  custName: {
    fontSize: 14,
    fontWeight: "700",
    color: theme.colors.text,
  },

  custPhone: {
    fontSize: 11,
    color: theme.colors.textSecondary,
    fontStyle: "italic",
  },

  liveHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },

  liveBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: theme.colors.surfaceAlt,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },

  liveBadgeDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },

  liveBadgeText: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.colors.textSecondary,
  },

  liveInfoRow: {
    flexDirection: "row",
    gap: 10,
  },

  liveInfoBox: {
    flex: 1,
    backgroundColor: theme.colors.surfaceAlt,
    borderRadius: 12,
    padding: 10,
    gap: 4,
  },

  liveInfoLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.colors.textSecondary,
  },

  liveInfoValue: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.colors.text,
    lineHeight: 17,
  },

  liveActionRow: {
    flexDirection: "row",
    gap: 10,
  },

  liveActionBtn: {
    flex: 1,
    marginTop: 2,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: theme.colors.primary + "10",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.colors.primary + "30",
    paddingVertical: 10,
  },

  liveActionText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.colors.primary,
  },

  trackingMap: {
    width: "100%",
    height: 210,
    borderRadius: 14,
    overflow: "hidden",
    marginBottom: 4,
  },

  liveHint: {
    fontSize: 11,
    lineHeight: 17,
    color: theme.colors.textSecondary,
  },

  infoList: {
    gap: 10,
  },

  infoRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },

  infoLabel: {
    fontSize: 13,
    color: theme.colors.textSecondary,
    width: 60,
  },

  infoVal: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.colors.text,
    flex: 1,
  },

  locationBtn: {
    marginTop: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: theme.colors.primary + "10",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.colors.primary + "30",
    paddingVertical: 10,
  },

  locationBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.colors.primary,
  },

  photoLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 8,
  },

  photoLabel: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.colors.text,
  },

  attachmentImage: {
    width: "100%",
    height: 180,
    borderRadius: 12,
  },

  timerCard: {
    backgroundColor: theme.dark ? theme.colors.accentSoft : theme.colors.primaryPressed,
    borderRadius: 14,
    padding: 16,
    gap: 12,
    shadowColor: theme.colors.accent,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.18,
    shadowRadius: 12,
    elevation: 3,
  },

  timerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },

  timerLiveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.colors.danger,
  },

  timerLiveText: {
    fontSize: 11,
    fontWeight: "800",
    color: "rgba(255,255,255,0.7)",
    letterSpacing: 2,
  },

  timerDisplay: {
    fontSize: 40,
    fontWeight: "800",
    color: theme.colors.onBrand,
    textAlign: "center",
    letterSpacing: 4,
  },

  billingRow: {
    flexDirection: "row",
    backgroundColor: "rgba(255,255,255,0.1)",
    borderRadius: 14,
    padding: 10,
    alignItems: "center",
  },

  billingItem: {
    flex: 1,
    alignItems: "center",
    gap: 4,
  },

  rateMissingNote: {
    marginTop: 12,
    fontSize: 12,
    color: theme.colors.danger,
    textAlign: "center",
    lineHeight: 17,
    fontWeight: "600",
  },
  billingLabel: {
    fontSize: 10,
    color: "rgba(255,255,255,0.6)",
    fontWeight: "600",
  },

  billingVal: {
    fontSize: 14,
    fontWeight: "800",
  },

  billingDivider: {
    width: 1,
    height: 30,
    backgroundColor: "rgba(255,255,255,0.2)",
  },

  actionRowWrap: {
    flexDirection: "row",
    gap: 10,
  },

  arrivedSection: {
    gap: 10,
  },

  otpInfo: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    backgroundColor: theme.colors.primary + "10",
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: theme.colors.primary + "30",
  },

  otpInfoText: {
    flex: 1,
    fontSize: 13,
    color: theme.colors.primary,
    lineHeight: 18,
    fontWeight: "500",
  },

  pinHintBox: {
    backgroundColor: theme.colors.primary + "10",
    borderRadius: 14,
    padding: 14,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: theme.colors.primary + "25",
  },

  pinHintLabel: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.colors.primary,
    marginBottom: 6,
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },

  pinHintValue: {
    fontSize: 26,
    fontWeight: "900",
    color: theme.colors.text,
    letterSpacing: 3,
    marginBottom: 6,
  },

  pinHintText: {
    fontSize: 12,
    color: theme.colors.textMuted,
    lineHeight: 18,
  },

  completedBox: {
    backgroundColor: theme.colors.successSoft,
    borderRadius: 16,
    padding: 16,
    gap: 8,
  },

  invoiceSummaryRow: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.successSoft,
    paddingTop: 10,
    marginTop: 4,
    gap: 6,
  },

  invoiceSummaryItem: {
    flexDirection: "row",
    justifyContent: "space-between",
  },

  invoiceSummaryLabel: {
    fontSize: 13,
    color: theme.colors.success,
  },

  invoiceSummaryValue: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.colors.success,
  },

  invoiceTotalItem: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.successSoft,
    paddingTop: 6,
    marginTop: 2,
  },

  invoiceTotalLabel: {
    fontSize: 14,
    fontWeight: "800",
    color: theme.colors.success,
  },

  invoiceTotalValue: {
    fontSize: 15,
    fontWeight: "900",
    color: theme.colors.primary,
  },

  paymentConfirmedBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: theme.colors.successSoft,
    borderRadius: 10,
    padding: 10,
    marginTop: 4,
  },

  paymentConfirmedText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.colors.success,
  },

  invoiceModalRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 8,
  },

  invoiceModalLabel: {
    fontSize: 13,
    color: theme.colors.textSecondary,
    minWidth: 110,
  },

  invoiceModalValue: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.colors.text,
    textAlign: "right",
    flexShrink: 1,
    minWidth: 0,
  },

  completedTitle: {
    textAlign: "center",
    fontSize: 16,
    fontWeight: "800",
    color: theme.colors.success,
  },

  completedText: {
    textAlign: "center",
    fontSize: 13,
    color: theme.colors.success,
  },

  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    justifyContent: "center",
    paddingHorizontal: 16,
    paddingVertical: 24,
  },

  modalBox: {
    backgroundColor: theme.colors.surface,
    borderRadius: 24,
    padding: 20,
    paddingBottom: 24,
    maxHeight: "85%",
    gap: 16,
  },

  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },

  modalIcon: {
    width: 48,
    height: 48,
    borderRadius: 14,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },

  modalTitle: {
    fontSize: 17,
    fontWeight: "800",
    color: theme.colors.text,
  },

  modalSubtitle: {
    fontSize: 12,
    color: theme.colors.textSecondary,
  },

  otpInputRow: {
    flexDirection: "row",
    gap: 12,
    justifyContent: "center",
  },

  otpBox: {
    width: 54,
    height: 58,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: theme.colors.border,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surfaceAlt,
  },

  otpBoxFilled: {
    borderColor: theme.colors.primary,
    backgroundColor: theme.colors.primary + "10",
  },

  otpBoxActive: {
    borderColor: theme.colors.primary,
    borderWidth: 2.5,
  },

  otpBoxText: {
    fontSize: 28,
    fontWeight: "800",
    color: theme.colors.text,
  },

  hiddenInput: {
    position: "absolute",
    opacity: 0,
    height: 1,
    width: 1,
  },

  otpError: {
    textAlign: "center",
    fontSize: 13,
    color: theme.colors.danger,
    fontWeight: "600",
  },
});
