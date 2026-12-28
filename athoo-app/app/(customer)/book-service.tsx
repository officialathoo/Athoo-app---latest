import { useSettings } from "@/context/SettingsContext";
import { AthooMapFallback } from "@/components/maps/AthooMapFallback";
import { BookingPriceSummary, BookingProgress } from "@/components/design";
import { Icon } from "@/components/ui/Icon";
import { LinearGradient } from "expo-linear-gradient";
import { router, useLocalSearchParams } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import { pickFromCamera, pickFromGallery } from "@/utils/mediaPicker";
import * as Location from "expo-location";
import React, { useEffect, useRef, useState , useMemo} from "react";
import {
  ActivityIndicator,
  FlatList,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/context/ThemeContext";
import type { AthooTheme } from "@/design/theme";
import { redesign } from "@/design/redesign";
import { getCategoryAppearance } from "@/utils/categoryAppearance";
import { type ServiceCategory } from "@/data/services";
import { useCategories } from "@/context/CategoriesContext";
import { api } from "@/services/api";
import { uploadPickedImage, type UploadProgress } from "@/services/storage";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { reverseGeocode } from "@/services/maps";
import { LocationSearchPicker, type LocationSelection } from "@/components/maps/LocationSearchPicker";
import { getFastForegroundLocation } from "@/services/location";
import AsyncStorage from "@react-native-async-storage/async-storage";

const LIVE_LOCATION_CONSENT_KEY = "athoo_live_location_consent_v1";
const MATERIALS_DISCLAIMER_KEY = "athoo_materials_disclaimer_v1";
import { TimePicker, formatTimeValue, type TimeValue } from "@/components/ui/TimePicker";
import { isPastOrTooSoon } from "@/utils/dateTime";
import { apiErrorToMessage } from "@/lib/apiError";

function getDates(maxAdvanceDays: number, sameDayEnabled: boolean) {
  const dates = [];
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  for (let i = sameDayEnabled ? 0 : 1; i <= maxAdvanceDays; i++) {
    const d = new Date();
    d.setDate(d.getDate() + i);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    dates.push({
      label: i === 0 ? "Today" : i === 1 ? "Tomorrow" : days[d.getDay()],
      date: `${year}-${month}-${day}`,
      dayNum: d.getDate(),
      monthAbbr: months[d.getMonth()],
    });
  }
  return dates;
}


const STEPS = ["Category", "Location", "Details", "Schedule", "Offer"];

export default function BookServiceScreen() {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const liveConsentStyles = useMemo(() => createLiveConsentStyles(theme), [theme]);
  const {
    serviceId: paramServiceId,
    pickedAddress: paramPickedAddress,
    pickedLat: paramPickedLat,
    pickedLng: paramPickedLng,
    negotiatedHourlyRate: paramNegotiatedHourlyRate,
    providerId: paramProviderId,
    providerName: paramProviderName,
    providerRate: paramProviderRate,
    serviceName: paramServiceName,
    prefillAddress: paramPrefillAddress,
    prefillDescription: paramPrefillDescription,
    previousBookingId: paramPreviousBookingId,
  } = useLocalSearchParams<{
    serviceId?: string;
    pickedAddress?: string;
    pickedLat?: string;
    pickedLng?: string;
    negotiatedHourlyRate?: string;
    providerId?: string;
    providerName?: string;
    providerRate?: string;
    serviceName?: string;
    prefillAddress?: string;
    prefillDescription?: string;
    previousBookingId?: string;
  }>();

  const isDirectBooking = !!paramProviderId;

  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === "web" ? 67 : insets.top;
  const { user } = useAuth();
  const { showError } = useToast();
  const { categories, getCategoryBySlug } = useCategories();

  const [step, setStep] = useState(paramProviderId ? 1 : paramServiceId ? 1 : 0);
  const [selectedCategory, setSelectedCategory] = useState<ServiceCategory | null>(null);

  useEffect(() => {
    if (categories.length === 0 || selectedCategory) return;
    const foundBySlug = paramServiceId ? getCategoryBySlug(paramServiceId) : null;
    const normalizedServiceName = String(paramServiceName || "").trim().toLowerCase();
    const foundByName = normalizedServiceName
      ? categories.find((category) => String(category.name || "").trim().toLowerCase() === normalizedServiceName)
      : null;
    const found = foundBySlug || foundByName;
    if (found) setSelectedCategory(found as ServiceCategory);
  }, [paramServiceId, paramServiceName, categories, getCategoryBySlug, selectedCategory]);

  const initialAddress = paramPickedAddress || paramPrefillAddress || "";
  const [address, setAddress] = useState(initialAddress);
  const [loadingAddress, setLoadingAddress] = useState(false);
  const [locationPickerVisible, setLocationPickerVisible] = useState(false);
  const [userLocation, setUserLocation] = useState<{ latitude: number; longitude: number } | null>(
    paramPickedLat && paramPickedLng
      ? { latitude: parseFloat(paramPickedLat), longitude: parseFloat(paramPickedLng) }
      : null
  );
  const [savedAddresses, setSavedAddresses] = useState<Array<{
    id: string;
    label: string;
    address: string;
    latitude?: number | null;
    longitude?: number | null;
    locationCity?: string | null;
    locationArea?: string | null;
    locationProvince?: string | null;
    locationCountryCode?: string | null;
    locationSource?: string | null;
    locationAccuracy?: number | null;
    locationConfirmedAt?: string | null;
  }>>([]);
  const [locationMeta, setLocationMeta] = useState<{
    city: string;
    area: string;
    province?: string;
    countryCode: string;
    source: "search" | "current" | "saved" | "recent" | "map" | "pin" | "repeat_booking";
    accuracy?: number | null;
    confirmedAt: string;
  } | null>(null);

  useEffect(() => {
    if (!user) return;
    api.getAddresses().then((res) => {
      if (res?.addresses?.length > 0) setSavedAddresses(res.addresses);
    }).catch(() => {});
  }, [user]);

  const [description, setDescription] = useState(paramPrefillDescription || "");
  const [videoUri, setVideoUri] = useState<string | null>(null);
  const [videoFileName, setVideoFileName] = useState("booking-video.mp4");
  const [videoMimeType, setVideoMimeType] = useState("video/mp4");
  const [uploadingVideo, setUploadingVideo] = useState(false);
  const [videoUploadProgress, setVideoUploadProgress] = useState<UploadProgress | null>(null);

  const { settings: bookingPolicy } = useSettings();
  const dates = useMemo(() => getDates(bookingPolicy.bookingMaxAdvanceDays, bookingPolicy.bookingSameDayEnabled),
    [bookingPolicy.bookingMaxAdvanceDays, bookingPolicy.bookingSameDayEnabled]);
  const [dateChoice, setSelectedDate] = useState<string | null>(null);
  const selectedDate = dateChoice && dates.some(day => day.date === dateChoice) ? dateChoice : dates[0].date;
  const [timeValue, setTimeValue] = useState<TimeValue>({ hour: 8, minute: 0, period: "AM" });
  const selectedTime = formatTimeValue(timeValue);

  const [resolvedProviderRate, setResolvedProviderRate] = useState<number>(Number(paramProviderRate || 0));
  const [offerHourlyRate, setOfferHourlyRate] = useState(
    paramNegotiatedHourlyRate ? String(paramNegotiatedHourlyRate) : paramProviderRate ? String(paramProviderRate) : ""
  );

  useEffect(() => {
    if (!paramProviderId || resolvedProviderRate > 0) return;
    let cancelled = false;
    api.getProvider(String(paramProviderId))
      .then((res: any) => {
        const rate = Number(res?.provider?.ratePerHour || res?.provider?.hourlyRate || 0);
        if (!cancelled && rate > 0) {
          setResolvedProviderRate(rate);
          setOfferHourlyRate((prev) => prev.trim() ? prev : String(rate));
        }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [paramProviderId, resolvedProviderRate]);
  const getCategorySuggestedHourlyRate = React.useCallback(() => {
    const cat: any = selectedCategory || {};
    const directRate = Number(resolvedProviderRate || paramProviderRate || 0);
    if (directRate > 0) return directRate;
    const avg = Number(cat.averageHourlyRate || cat.average_hourly_rate || cat.avgHourlyRate || cat.avg_hourly_rate || cat.ratePerHour || cat.rate_per_hour || 0);
    if (avg > 0) return avg;
    const min = Number(cat.minHourlyRate || cat.min_hourly_rate || 0);
    const max = Number(cat.maxHourlyRate || cat.max_hourly_rate || 0);
    if (min > 0 && max > 0) return Math.round((min + max) / 2);
    if (min > 0) return min;
    if (max > 0) return max;
    return 500;
  }, [selectedCategory, paramProviderRate, resolvedProviderRate]);

  useEffect(() => {
    const defaultRate = paramNegotiatedHourlyRate || resolvedProviderRate || paramProviderRate || getCategorySuggestedHourlyRate();
    if (defaultRate && !offerHourlyRate.trim()) setOfferHourlyRate(String(defaultRate));
  }, [paramNegotiatedHourlyRate, paramProviderRate, resolvedProviderRate, selectedCategory, getCategorySuggestedHourlyRate]);
  const [travelCharge, setTravelCharge] = useState("500");
  const [manualDetails, setManualDetails] = useState("");
  const [reversingGeo, setReversingGeo] = useState(false);
  const [gpsAccuracyText, setGpsAccuracyText] = useState("");

  const [promoCode, setPromoCode] = useState("");
  const [promoValidating, setPromoValidating] = useState(false);
  const [appliedPromo, setAppliedPromo] = useState<{ code: string; estimatedDiscount: number; minBookingValue: number; description: string | null } | null>(null);
  const [promoError, setPromoError] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const submitInFlightRef = useRef(false);
  const submittedRef = useRef(false);
  const directBookingRequestIdRef = useRef<string | null>(null);
  const broadcastRequestIdRef = useRef<string | null>(null);
  const [broadcastId, setBroadcastId] = useState<string | null>(null);
  const [broadcastDelivery, setBroadcastDelivery] = useState<{
    matchedCount: number;
    expansionQueued: boolean;
  } | null>(null);

  const resolveLocationMeta = async (
    latitude: number,
    longitude: number,
    source: "search" | "current" | "saved" | "recent" | "map" | "pin" | "repeat_booking",
    accuracy?: number | null,
  ) => {
    try {
      const results = await Location.reverseGeocodeAsync({ latitude, longitude });
      const place = results[0];
      const city = place?.city || place?.subregion || place?.region || "";
      const area = place?.district || place?.subregion || place?.name || place?.street || "";
      const countryCode = place?.isoCountryCode?.trim().toUpperCase() || "";
      if (!city.trim() || !area.trim() || !countryCode) return null;
      return {
        city: city.trim(),
        area: area.trim(),
        province: place?.region?.trim() || undefined,
        countryCode,
        source,
        accuracy: accuracy ?? null,
        confirmedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  };

  const applyLocationSelection = async (selection: LocationSelection) => {
    setAddress(selection.address);
    setUserLocation({ latitude: selection.latitude, longitude: selection.longitude });
    const supplied = selection.city?.trim() && selection.area?.trim() && selection.countryCode?.trim()
      ? {
          city: selection.city.trim(),
          area: selection.area.trim(),
          province: selection.province?.trim() || undefined,
          countryCode: selection.countryCode?.trim().toUpperCase() || "",
          source: selection.source,
          accuracy: selection.accuracy ?? null,
          confirmedAt: selection.confirmedAt || new Date().toISOString(),
        }
      : await resolveLocationMeta(selection.latitude, selection.longitude, selection.source, selection.accuracy);
    setLocationMeta(supplied);
    if (!supplied) {
      showError("Confirm service area", "Athoo could not confirm the city and area for this pin. Search the exact address or move the pin slightly and try again.");
    }
    if (selection.accuracy != null) {
      setGpsAccuracyText(`GPS: ±${Math.round(selection.accuracy)} m`);
    } else {
      setGpsAccuracyText("");
    }
  };

  const detectCurrentLocation = async () => {
    setLoadingAddress(true);
    setGpsAccuracyText("Acquiring GPS…");
    try {
      const result = await getFastForegroundLocation({
        timeoutMs: 12_000,
        maxCacheAgeMs: 5 * 60 * 1000,
        requiredAccuracy: 60,
        freshAccuracy: "highest",
        preferFresh: true,
        requireFresh: true,
        rationaleTitle: "Location permission",
        rationaleBody: "ATHOO uses your location to auto-detect your address so the provider can find you.",
      });
      if (!result.location) {
        setGpsAccuracyText("");
        showError("Location Error", "Could not detect your location. Please check GPS or search your address manually.");
        return;
      }

      if (result.location.accuracy != null) {
        setGpsAccuracyText(`GPS: ±${Math.round(result.location.accuracy)} m${result.stale ? " (cached)" : ""}`);
      }
      const coords = { latitude: result.location.latitude, longitude: result.location.longitude };
      setUserLocation(coords);

      const [{ label: resolved }, meta] = await Promise.all([
        smartReverseGeocode(coords.latitude, coords.longitude),
        resolveLocationMeta(coords.latitude, coords.longitude, "current", result.location.accuracy),
      ]);
      setAddress(resolved);
      setLocationMeta(meta);
      if (!meta) showError("Confirm service area", "We found your GPS pin but could not confirm its city and area. Please search the exact address.");
    } catch {
      setGpsAccuracyText("");
      showError("Location Error", "Could not detect your location.");
    } finally {
      setLoadingAddress(false);
    }
  };

  /**
   * Return true if a geocoded label is too vague to be a usable job address.
   * Triggers the "please add house/street" prompt.
   */
  const isCityOnly = (label: string): boolean => {
    if (!label) return true;
    // Raw coordinate strings (e.g. "33.73621, 73.20715")
    if (/^\d+\.\d+,\s*\d+\.\d+$/.test(label.trim())) return true;
    if (!label.includes(",")) return true;
    const parts = label.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 3) return false; // road + area + city = good
    // All parts identical → city repeated
    const unique = new Set(parts.map((p) => p.toLowerCase()));
    if (unique.size === 1) return true;
    // All parts are admin-area words
    const adminWords = /territory|province|capital|district|division|region|islamabad|lahore|karachi|rawalpindi|faisalabad|peshawar|quetta/i;
    if (parts.every((p) => adminWords.test(p))) return true;
    return false;
  };

  /**
   * Reverse geocode with the best source available on the device.
   *
   * Priority:
   *  1. Device OS geocoder — the device geocoder available on the operating system.
   *     These both have real street/neighbourhood data for Pakistan.
   *  2. Server Nominatim proxy — fallback when OS geocoder is too vague.
   *  3. Raw coordinates — last resort; always prompts for manual entry.
   */
  const smartReverseGeocode = async (
    lat: number,
    lng: number,
  ): Promise<{ label: string; cityOnly: boolean }> => {
    // 1. Device OS geocoder — best on-device map data (device)
    try {
      const deviceLabel = await deviceReversGeocode(lat, lng);
      if (deviceLabel && !isCityOnly(deviceLabel)) {
        return { label: deviceLabel, cityOnly: false };
      }
      // Device returned only city; try server Nominatim for more detail
      const serverLabel = await reverseGeocode(lat, lng);
      const serverIsCoords = serverLabel ? /^\d+\.\d+/.test(serverLabel.trim()) : true;
      if (serverLabel && !isCityOnly(serverLabel) && !serverIsCoords) {
        return { label: serverLabel, cityOnly: false };
      }
      // Both sources vague — use device result (cleaner) + flag for manual prompt
      const best = deviceLabel && !serverIsCoords ? deviceLabel : serverLabel ?? deviceLabel;
      if (best && !serverIsCoords) return { label: best, cityOnly: true };
      if (deviceLabel) return { label: deviceLabel, cityOnly: true };
    } catch { /* fall through */ }

    // 2. Server-only fallback
    try {
      const serverLabel = await reverseGeocode(lat, lng);
      if (serverLabel && !/^\d+\.\d+/.test(serverLabel.trim())) {
        return { label: serverLabel, cityOnly: isCityOnly(serverLabel) };
      }
    } catch { /* fall through */ }

    // 3. Raw coordinates
    return { label: `${lat.toFixed(5)}, ${lng.toFixed(5)}`, cityOnly: true };
  };

  /**
   * Build a clean label from the device's OS geocoder (the device geocoder).
   * Skips name when it duplicates the city to avoid "Islamabad, Islamabad".
   */
  const deviceReversGeocode = async (lat: number, lng: number): Promise<string | null> => {
    try {
      const geo = await Location.reverseGeocodeAsync({ latitude: lat, longitude: lng });
      if (!geo.length) return null;
      const g = geo[0];
      const parts: string[] = [];
      if (g.streetNumber && g.street) parts.push(`${g.streetNumber} ${g.street}`);
      else if (g.street) parts.push(g.street);
      // Add name only if it adds info (not just the city repeated)
      const nameIsCity = g.name && g.city && g.name.trim().toLowerCase() === g.city.trim().toLowerCase();
      if (g.name && !nameIsCity && !/^\d/.test(g.name) && !parts.includes(g.name)) parts.push(g.name);
      const area = g.district && g.district !== g.city ? g.district : null;
      if (area && !parts.includes(area)) parts.push(area);
      if (g.city && !parts.includes(g.city)) parts.push(g.city);
      const label = [...new Set(parts.filter(Boolean))].join(", ");
      return label.length >= 3 ? label : null;
    } catch {
      return null;
    }
  };

  const onPinDragEnd = async (e: { nativeEvent: { coordinate: { latitude: number; longitude: number } } }) => {
    const { latitude, longitude } = e.nativeEvent.coordinate;
    setUserLocation({ latitude, longitude });
    setReversingGeo(true);
    try {
      const [{ label }, meta] = await Promise.all([
        smartReverseGeocode(latitude, longitude),
        resolveLocationMeta(latitude, longitude, "pin"),
      ]);
      setAddress(label);
      setLocationMeta(meta);
    } catch { /* keep old address label */ }
    finally { setReversingGeo(false); }
  };

  const pickVideo = async (fromCamera: boolean) => {
    const options = {
      mediaTypes: "videos" as any,
      videoMaxDuration: 30,
      allowsEditing: false,
      quality: 0.55,
      videoQuality: ImagePicker.UIImagePickerControllerQualityType.Medium,
    } as any;
    const result = fromCamera ? await pickFromCamera(options) : await pickFromGallery(options);
    if (!result || result.canceled || !result.assets?.length) return;
    const asset = result.assets[0];
    if (asset.duration && asset.duration > 30000) {
      Alert.alert("Too Long", "Please select a video under 30 seconds.");
      return;
    }
    const inferredName = (asset as any).fileName || (asset.uri?.split("/").pop()) || "booking-video.mp4";
    const inferredType = (asset as any).mimeType || (inferredName.toLowerCase().endsWith(".mov") ? "video/quicktime" : "video/mp4");
    setVideoFileName(inferredName);
    setVideoMimeType(inferredType);
    setVideoUri(asset.uri);
    setVideoUploadProgress(null);
  };

  const canProceed = () => {
    if (step === 0) return !!selectedCategory;
    if (step === 1) return address.trim().length > 5;
    return true;
  };

  const addressIsCityOnly = isCityOnly(address) && !manualDetails.trim();

  const validatePromo = async () => {
    const code = promoCode.trim().toUpperCase();
    if (!code) return;
    setPromoValidating(true);
    setPromoError("");
    setAppliedPromo(null);
    try {
      const offerVal = offerHourlyRate.trim() ? Math.max(0, parseInt(offerHourlyRate, 10) || 0) : 0;
      const travelVal = travelCharge.trim() ? Math.max(0, parseInt(travelCharge, 10) || 0) : 0;
      const estimatedBookingValue = offerVal + travelVal;
      const res = await api.validatePromo(code, estimatedBookingValue);
      if (res.promo) {
        setAppliedPromo({
          code: res.promo.code,
          estimatedDiscount: res.discount ?? 0,
          minBookingValue: res.promo.minBookingValue ?? 0,
          description: res.promo.description,
        });
      } else {
        setPromoError("Invalid or expired promo code.");
      }
    } catch (e: any) {
      setPromoError(apiErrorToMessage(e, "This promo code is invalid or expired."));
    } finally {
      setPromoValidating(false);
    }
  };

  const [showLiveConsent, setShowLiveConsent] = useState(false);
  const pendingSubmitRef = React.useRef<null | (() => void)>(null);

  const [showMaterialsDisclaimer, setShowMaterialsDisclaimer] = useState(false);
  const [materialsAccepted, setMaterialsAccepted] = useState(false);
  const materialsResolveRef = React.useRef<((v: boolean) => void) | null>(null);

  const ensureMaterialsDisclaimer = async (): Promise<boolean> => {
    try {
      const stored = await AsyncStorage.getItem(MATERIALS_DISCLAIMER_KEY);
      if (stored === "1") return true;
    } catch {}
    return new Promise<boolean>((resolve) => {
      materialsResolveRef.current = resolve;
      setMaterialsAccepted(false);
      setShowMaterialsDisclaimer(true);
    });
  };

  const acceptMaterialsDisclaimer = async () => {
    try { await AsyncStorage.setItem(MATERIALS_DISCLAIMER_KEY, "1"); } catch {}
    setShowMaterialsDisclaimer(false);
    const fn = materialsResolveRef.current;
    materialsResolveRef.current = null;
    if (fn) fn(true);
  };

  const declineMaterialsDisclaimer = () => {
    setShowMaterialsDisclaimer(false);
    const fn = materialsResolveRef.current;
    materialsResolveRef.current = null;
    if (fn) fn(false);
  };

  const ensureLiveLocationConsent = async (): Promise<boolean> => {
    try {
      const stored = await AsyncStorage.getItem(LIVE_LOCATION_CONSENT_KEY);
      if (stored === "1") return true;
    } catch {
      // If storage fails, fall through and ask — better safe.
    }
    return new Promise<boolean>((resolve) => {
      pendingSubmitRef.current = () => resolve(true);
      // Store decline path on the modal buttons themselves via state.
      (pendingSubmitRef as any).reject = () => resolve(false);
      setShowLiveConsent(true);
    });
  };

  const acceptLiveConsent = async () => {
    try { await AsyncStorage.setItem(LIVE_LOCATION_CONSENT_KEY, "1"); } catch {}
    setShowLiveConsent(false);
    const fn = pendingSubmitRef.current;
    pendingSubmitRef.current = null;
    if (fn) fn();
  };

  const declineLiveConsent = () => {
    setShowLiveConsent(false);
    const reject = (pendingSubmitRef as any).reject as (() => void) | undefined;
    pendingSubmitRef.current = null;
    (pendingSubmitRef as any).reject = null;
    if (reject) reject();
  };

  const handleSubmit = async () => {
    if (submitInFlightRef.current || submittedRef.current) return;
    submitInFlightRef.current = true;
    try {
      if (!user) { showError("Login Required", "Please log in to continue."); return; }
      if (!selectedCategory) { showError("Error", "No category selected."); return; }
      if (!address.trim()) { showError("Error", "Please enter your address."); return; }
      const hourlyInput = offerHourlyRate.trim();
      const travelInput = travelCharge.trim();
      const parsedOffer = hourlyInput ? Number(hourlyInput) : undefined;
      const parsedTravelCharge = travelInput ? Number(travelInput) : 500;
      if (parsedOffer !== undefined && (!/^\d+$/.test(hourlyInput) || !Number.isSafeInteger(parsedOffer) || parsedOffer > 10_000_000)) {
        showError("Invalid hourly offer", "Enter a whole-rupee hourly offer between 0 and 10,000,000.");
        return;
      }
      if (travelInput && (!/^\d+$/.test(travelInput) || !Number.isSafeInteger(parsedTravelCharge) || parsedTravelCharge > 1_000_000)) {
        showError("Invalid travelling charge", "Enter a whole-rupee travelling charge between 0 and 1,000,000.");
        return;
      }
      if (!userLocation) { showError("Confirm location", "Choose the service address from search, GPS, a saved place, or the map pin."); return; }
      setSubmitting(true);
      let verifiedLocationMeta = locationMeta;
      if (!verifiedLocationMeta) {
        verifiedLocationMeta = await resolveLocationMeta(
          userLocation.latitude,
          userLocation.longitude,
          paramPreviousBookingId ? "repeat_booking" : "map",
        );
        setLocationMeta(verifiedLocationMeta);
      }
      if (!verifiedLocationMeta) {
        showError("Confirm city and area", "Athoo could not verify the city and area for this service address. Search the exact address again before booking.");
        return;
      }
      const dateTimeError = isPastOrTooSoon(selectedDate, selectedTime, bookingPolicy.minBookingNoticeHours * 60);
      if (dateTimeError) {
        showError("Invalid booking time", dateTimeError);
        return;
      }

      // First-time live-location consent — explicit modal before the user's
      // first ever booking so they understand the provider will be able to see
      // their location while the job is active. Stored locally; only asked once.
      const disclaimerAccepted = await ensureMaterialsDisclaimer();
      if (!disclaimerAccepted) {
        showError("Agreement required", "Please read and accept the materials & spare parts disclaimer to continue.");
        return;
      }

      const consented = await ensureLiveLocationConsent();
      if (!consented) {
        showError("Consent required", "Live location sharing is needed so providers can find you. You can revisit this any time from Settings.");
        return;
      }

      let videoUrl: string | undefined;
      if (videoUri) {
        try {
          setUploadingVideo(true);
          setVideoUploadProgress({ loaded: 0, percent: 0, stage: "preparing" });
          videoUrl = await uploadPickedImage(videoUri, videoFileName, videoMimeType, setVideoUploadProgress);
        } catch (e: any) {
          showError("Video not uploaded", apiErrorToMessage(e, "We couldn't upload the video. You can continue without it."));
          videoUrl = undefined;
        } finally {
          setUploadingVideo(false);
          setVideoUploadProgress(null);
        }
      }

      const finalAddress = [address.trim(), manualDetails.trim()].filter(Boolean).join(" — ");

      if (isDirectBooking && paramProviderId) {
        if (!directBookingRequestIdRef.current) {
          directBookingRequestIdRef.current = `booking-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        }
        await api.createBooking({
          clientRequestId: directBookingRequestIdRef.current,
          providerId: paramProviderId,
          service: selectedCategory.name,
          categorySlug: (selectedCategory as any).slug || selectedCategory.id,
          description: description.trim() || undefined,
          videoUrl,
          address: finalAddress,
          pickedLat: userLocation.latitude,
          pickedLng: userLocation.longitude,
          locationCity: verifiedLocationMeta.city,
          locationArea: verifiedLocationMeta.area,
          locationProvince: verifiedLocationMeta.province,
          locationCountryCode: verifiedLocationMeta.countryCode,
          locationSource: verifiedLocationMeta.source,
          locationAccuracy: verifiedLocationMeta.accuracy,
          locationConfirmedAt: verifiedLocationMeta.confirmedAt,
          scheduledDate: selectedDate,
          scheduledTime: selectedTime,
          price: parsedOffer && parsedOffer >= 100 ? parsedOffer : undefined,
          visitCharge: parsedTravelCharge,
          promoCode: appliedPromo?.code,
        });
        submittedRef.current = true;
        directBookingRequestIdRef.current = null;
        Alert.alert(
          "Booking Sent!",
          `Your request has been sent directly to ${paramProviderName || "the provider"}. You'll be notified once they accept.`,
          [{ text: "OK", onPress: () => router.replace("/(customer)/(tabs)/bookings" as any) }]
        );
      } else {
        if (!broadcastRequestIdRef.current) {
          broadcastRequestIdRef.current = `broadcast-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        }
        const res = await api.createBroadcastRequest({
          clientRequestId: broadcastRequestIdRef.current,
          // Provider profiles store approved category slugs. Sending the
          // category UUID here made matching depend on the display label and
          // could silently exclude providers when a custom slug differed from
          // the category name.
          service: (selectedCategory as any).slug || selectedCategory.id,
          serviceLabel: selectedCategory.name,
          serviceIcon: selectedCategory.icon,
          description: description.trim() || undefined,
          videoUrl,
          address: finalAddress,
          latitude: userLocation.latitude,
          longitude: userLocation.longitude,
          locationCity: verifiedLocationMeta.city,
          locationArea: verifiedLocationMeta.area,
          locationProvince: verifiedLocationMeta.province,
          locationCountryCode: verifiedLocationMeta.countryCode,
          locationSource: verifiedLocationMeta.source,
          locationAccuracy: verifiedLocationMeta.accuracy,
          locationConfirmedAt: verifiedLocationMeta.confirmedAt,
          scheduledDate: selectedDate,
          scheduledTime: selectedTime,
          customerOffer: parsedOffer && parsedOffer >= 100 ? parsedOffer : undefined,
          promoCode: appliedPromo?.code,
          travellingCharge: parsedTravelCharge,
        });
        submittedRef.current = true;
        broadcastRequestIdRef.current = null;
        setBroadcastDelivery(res.delivery
          ? {
              matchedCount: Number(res.delivery.matchedCount || 0),
              expansionQueued: Boolean(res.delivery.expansionQueued),
            }
          : null);
        setBroadcastId(res.request.id);
      }
    } catch (e: any) {
      const msg = apiErrorToMessage(e, "We couldn't submit your request. Please try again.");
      Alert.alert("Request not submitted", msg);
    } finally {
      submitInFlightRef.current = false;
      setSubmitting(false);
    }
  };

  if (broadcastId) {
    return (
      <View style={[styles.container, styles.successWrap, { paddingTop: topPad }]}>
        <View style={styles.successCircle}>
          <Icon name="send" size={40} color={theme.colors.onBrand} />
        </View>
        <Text style={styles.successTitle}>Request Broadcast!</Text>
        <Text style={styles.successSub}>
          {broadcastDelivery?.matchedCount === 0
            ? broadcastDelivery.expansionQueued
              ? `Your ${selectedCategory?.name} request is open. No provider matched the first radius yet, so Athoo will automatically try the expanded radius.`
              : `Your ${selectedCategory?.name} request is open, but no currently available provider matched the service, location, and radius requirements.`
            : `Your ${selectedCategory?.name} request has been sent to nearby providers. Responses will arrive shortly.`}
        </Text>
        <Pressable
          style={styles.viewResponsesBtn}
          onPress={() =>
            router.replace({ pathname: "/(customer)/broadcast-status", params: { requestId: broadcastId } } as any)
          }
        >
          <Icon name="users" size={18} color={theme.colors.onBrand} />
          <Text style={styles.btnText}>View Provider Responses</Text>
        </Pressable>
        <Pressable style={styles.homeBtn} onPress={() => router.replace("/(customer)/(tabs)/home" as any)}>
          <Text style={styles.homeBtnText}>Back to Home</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={[styles.container, { paddingTop: topPad }]}>
      <View style={styles.header}>
        <Pressable style={styles.backBtn} onPress={() => (step > 0 ? setStep(step - 1) : router.back())}>
          <Icon name="arrow-left" size={20} color={theme.colors.text} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={styles.headerTitle}>Book a Service</Text>
          <Text style={styles.headerSub}>{STEPS[step]} · Step {step + 1} of {STEPS.length}</Text>
        </View>
        <View style={{ width: 190 }}>
          <BookingProgress
            compact
            activeIndex={step}
            steps={STEPS.map((label, index) => ({
              key: label.toLowerCase(),
              label,
              icon: ["grid", "map-pin", "file-text", "calendar", "dollar-sign"][index],
            }))}
            testID="customer-booking-progress"
          />
        </View>
      </View>

      <LocationSearchPicker
        visible={locationPickerVisible}
        onClose={() => setLocationPickerVisible(false)}
        onSelect={applyLocationSelection}
        onChooseOnMap={() => void detectCurrentLocation()}
        bias={userLocation}
        savedLocations={savedAddresses}
      />

      {paramPreviousBookingId ? (
        <View style={styles.repeatNotice} testID="repeat-booking-prefill-notice">
          <Icon name="repeat" size={16} color={theme.colors.primary} />
          <Text style={styles.repeatNoticeText}>
            Reviewing a repeat booking{paramServiceName ? ` for ${paramServiceName}` : ""}. Confirm the date, time, address, and price before submitting.
          </Text>
        </View>
      ) : null}

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: insets.bottom + 100 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {step === 0 && (
          <View style={styles.section}>
            <Text style={styles.heading}>What service do you need?</Text>
            <Text style={styles.sub}>Select the type of work</Text>
            <View style={styles.grid}>
              {categories.map((cat) => {
                const sel = selectedCategory?.id === cat.id;
                const appearance = getCategoryAppearance(cat, theme);
                return (
                  <Pressable
                    key={cat.id}
                    style={[styles.catCard, { borderColor: sel ? appearance.accent : theme.colors.border }, sel && styles.catCardActive]}
                    onPress={() => setSelectedCategory(cat)}
                  >
                    <View style={[styles.catIcon, { backgroundColor: sel ? appearance.accent : appearance.background }]}>
                      <Icon name={cat.icon as any} size={22} color={sel ? appearance.onAccent : appearance.accent} />
                    </View>
                    <Text style={[styles.catName, sel && { color: appearance.accent, fontWeight: "800" }]}>{cat.name}</Text>
                    <Text style={styles.catDesc} numberOfLines={2}>{cat.description}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}

        {step === 1 && (
          <View style={styles.section}>
            <Text style={styles.heading}>Where's the job?</Text>
            <Text style={styles.sub}>Search or pick a saved address</Text>

            {savedAddresses.length > 0 && (
              <View style={styles.savedSection}>
                <Text style={styles.savedLabel}>Saved Addresses</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                  <View style={{ flexDirection: "row", gap: 8, paddingBottom: 4 }}>
                    {savedAddresses.map((sa) => {
                      const isActive = address === sa.address;
                      return (
                        <Pressable
                          key={sa.id}
                          style={[styles.savedChip, isActive && styles.savedChipActive]}
                          onPress={async () => {
                            setAddress(sa.address);
                            if (sa.latitude != null && sa.longitude != null) {
                              const latitude = Number(sa.latitude);
                              const longitude = Number(sa.longitude);
                              setUserLocation({ latitude, longitude });
                              const meta = sa.locationCity && sa.locationArea
                                ? {
                                    city: sa.locationCity,
                                    area: sa.locationArea,
                                    province: sa.locationProvince || undefined,
                                    countryCode: sa.locationCountryCode || "PK",
                                    source: "saved" as const,
                                    accuracy: sa.locationAccuracy ?? null,
                                    confirmedAt: new Date().toISOString(),
                                  }
                                : await resolveLocationMeta(latitude, longitude, "saved", sa.locationAccuracy);
                              setLocationMeta(meta);
                            }
                          }}
                        >
                          <Icon name="bookmark" size={12} color={isActive ? theme.colors.onBrand : theme.colors.primary} />
                          <Text style={[styles.savedChipText, isActive && styles.savedChipTextActive]} numberOfLines={1}>
                            {sa.label || sa.address}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </ScrollView>
              </View>
            )}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Search and choose service location"
              style={styles.searchBar}
              onPress={() => setLocationPickerVisible(true)}
            >
              <Icon name="search" size={16} color={theme.colors.textMuted} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.searchInput, !address && { color: theme.colors.textMuted }]} numberOfLines={2}>
                  {address || "Search street, area, landmark or city..."}
                </Text>
              </View>
              {address ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Clear selected address"
                  onPress={(event) => {
                    event.stopPropagation();
                    setAddress("");
                    setUserLocation(null);
                    setLocationMeta(null);
                    setGpsAccuracyText("");
                  }}
                  style={{ padding: 8 }}
                >
                  <Icon name="x" size={15} color={theme.colors.textMuted} />
                </Pressable>
              ) : (
                <Icon name="chevron-right" size={18} color={theme.colors.textMuted} />
              )}
            </Pressable>

            <Pressable style={styles.detectBtn} onPress={detectCurrentLocation} disabled={loadingAddress}>
              {loadingAddress
                ? <ActivityIndicator size="small" color={theme.colors.primary} />
                : <Icon name="navigation" size={15} color={theme.colors.primary} />}
              <Text style={styles.detectText}>
                {loadingAddress ? (gpsAccuracyText || "Detecting location…") : "Use Current Location"}
              </Text>
            </Pressable>

            {userLocation && (
              <View style={styles.mapCard}>
                <View style={styles.mapCardHeader}>
                  <Icon name="map-pin" size={13} color={theme.colors.primary} />
                  <Text style={styles.mapCardTitle}>Confirm Job Location</Text>
                  {reversingGeo && <ActivityIndicator size="small" color={theme.colors.primary} style={{ marginLeft: "auto" }} />}
                </View>
                <Text style={styles.mapCardHint}>Drag the pin to fine-tune your exact location</Text>
                <View style={styles.mapWrap}>
                  <AthooMapFallback latitude={userLocation.latitude} longitude={userLocation.longitude} draggable onCoordinateChange={(latitude, longitude) => void onPinDragEnd({ nativeEvent: { coordinate: { latitude, longitude } } })} />
                </View>
                <View style={styles.addrPreview}>
                  <Icon name="check-circle" size={13} color={theme.colors.success} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.addrLabel}>
                      {reversingGeo ? "Updating address…" : "Detected address"}
                    </Text>
                    <Text style={styles.addrText}>{address}</Text>
                    <Text style={styles.coordsText}>
                      {userLocation.latitude.toFixed(5)}, {userLocation.longitude.toFixed(5)}
                    </Text>
                  </View>
                </View>
              </View>
            )}

            {/* Manual address details — always shown when a location is set */}
            {(userLocation || address.trim().length > 5) && (
              <View style={styles.manualCard}>
                <View style={styles.manualCardHeader}>
                  <Icon name="edit-3" size={13} color={theme.colors.secondary} />
                  <Text style={styles.manualCardTitle}>
                    Add House / Street / Landmark
                  </Text>
                  <Text style={styles.optionalTag}> optional</Text>
                </View>
                <Text style={styles.manualCardHint}>
                  e.g. "House 12, Street 3" · "Near Rehan School" · "2nd floor, Azizabad"
                </Text>
                <TextInput
                  style={styles.manualInput}
                  value={manualDetails}
                  onChangeText={setManualDetails}
                  placeholder="House no., street, floor, shop name, landmark…"
                  placeholderTextColor={theme.colors.textMuted}
                  returnKeyType="done"
                  maxLength={120}
                />
                {addressIsCityOnly && (
                  <View style={styles.cityOnlyWarn}>
                    <Icon name="alert-triangle" size={12} color={theme.colors.warning} />
                    <Text style={styles.cityOnlyWarnText}>
                      Address looks like only a city name. Adding house/street details helps the provider find you.
                    </Text>
                  </View>
                )}
              </View>
            )}

            {address.trim().length > 0 && !userLocation && (
              <View style={styles.addrPreviewNoMap}>
                <Icon name="alert-circle" size={13} color={theme.colors.warning} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.addrLabel}>Address entered (no GPS pin)</Text>
                  <Text style={styles.addrText}>{address}</Text>
                  <Text style={styles.addrHintText}>Tap "Use Current Location" or pick from suggestions to set exact coordinates.</Text>
                </View>
              </View>
            )}
          </View>
        )}

        {step === 2 && (
          <View style={styles.section}>
            <Text style={styles.heading}>Describe the work</Text>
            <Text style={styles.sub}>Give providers detail to quote accurately (optional)</Text>
            <View style={styles.textAreaWrap}>
              <TextInput
                style={styles.textArea}
                value={description}
                onChangeText={setDescription}
                maxLength={4000}
                placeholder={"E.g. \"Kitchen pipe is leaking under the sink, started 2 days ago...\""}
                placeholderTextColor={theme.colors.textMuted}
                multiline
                numberOfLines={5}
                textAlignVertical="top"
              />
            </View>

            <Text style={styles.fieldLabel}>Attach a Video (optional · max 30s)</Text>
            <Text style={styles.fieldHint}>A short clip helps providers understand the job better</Text>

            {videoUri ? (
              <View>
                <View style={styles.videoChosen}>
                  <Icon name="video" size={18} color={theme.colors.success} />
                  <Text style={styles.videoChosenText}>Video attached</Text>
                  <Pressable onPress={() => { setVideoUri(null); setVideoUploadProgress(null); }} style={{ padding: 4 }}>
                    <Icon name="x" size={16} color={theme.colors.danger} />
                  </Pressable>
                </View>
                {videoUploadProgress ? (
                  <View style={styles.uploadProgressWrap}>
                    <View style={styles.uploadProgressTrack}>
                      <View style={[styles.uploadProgressFill, { width: `${videoUploadProgress.percent ?? 8}%` }]} />
                    </View>
                    <Text style={styles.uploadProgressText}>
                      {videoUploadProgress.stage === "preparing" ? "Preparing upload" : videoUploadProgress.stage === "processing" ? "Processing video" : `Uploading video ${videoUploadProgress.percent ?? 0}%`}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : (
              <View style={styles.videoBtns}>
                <Pressable style={styles.videoBtn} onPress={() => pickVideo(true)}>
                  <Icon name="camera" size={17} color={theme.colors.primary} />
                  <Text style={styles.videoBtnText}>Record</Text>
                </Pressable>
                <Pressable style={styles.videoBtn} onPress={() => pickVideo(false)}>
                  <Icon name="film" size={17} color={theme.colors.primary} />
                  <Text style={styles.videoBtnText}>Gallery</Text>
                </Pressable>
              </View>
            )}
          </View>
        )}

        {step === 3 && (
          <View style={styles.section}>
            <Text style={styles.heading}>When do you need it?</Text>
            <Text style={styles.sub}>
              Book up to {bookingPolicy.bookingMaxAdvanceDays} days ahead
            </Text>

            <Text style={styles.fieldLabel}>Select Date</Text>
            <FlatList horizontal showsHorizontalScrollIndicator={false} data={dates}
              keyExtractor={day => day.date} extraData={selectedDate}
              contentContainerStyle={{ gap: 10 }} initialNumToRender={7}
              renderItem={({ item: day }) => (
                <Pressable accessibilityRole="button" accessibilityState={{ selected: selectedDate === day.date }}
                  accessibilityLabel={day.date} onPress={() => setSelectedDate(day.date)}
                  style={[styles.dateCard, selectedDate === day.date && styles.dateCardActive]}>
                  <Text style={[styles.dayLbl, selectedDate === day.date && styles.dateActiveText]}>{day.label}</Text>
                  <Text style={[styles.dateNum, selectedDate === day.date && styles.dateActiveText]}>{day.dayNum}</Text>
                  <Text style={[styles.monthLbl, selectedDate === day.date && styles.dateActiveText]}>{day.monthAbbr}</Text>
                </Pressable>
              )}
            />

            <Text style={[styles.fieldLabel, { marginTop: 20 }]}>Select Time</Text>
            <TimePicker value={timeValue} onChange={setTimeValue} />
          </View>
        )}

        {step === 4 && (
          <View style={styles.section}>
            {/* Materials & spare parts notice */}
            <View style={styles.materialsWarning}>
              <View style={styles.materialsWarningHeader}>
                <Icon name="alert-triangle" size={15} color={theme.colors.warning} />
                <Text style={styles.materialsWarningTitle}>Important — Materials Not Included</Text>
              </View>
              <Text style={styles.materialsWarningText}>
                The service price covers <Text style={{ fontWeight: "700" }}>labor/service charges only</Text>. Materials, spare parts, gas refilling, consumables, and replacement items are <Text style={{ fontWeight: "700" }}>not included</Text>. Any material arrangements are directly between you and the provider. Athoo is not responsible for material payments, warranties, or disputes.
              </Text>
            </View>

            {/* Hourly rate info card — rate comes from the provider's profile, never a platform/category default */}
            {(() => {
              const providerRateNum = paramProviderRate ? parseInt(paramProviderRate, 10) : 0;
              if (isDirectBooking) {
                if (providerRateNum > 0) {
                  return (
                    <View style={styles.chargesCard}>
                      <Text style={styles.chargesTitle}>Provider Rate</Text>
                      <View style={[styles.chargesRow, { borderBottomWidth: 0 }]}>
                        <View style={[styles.chargesIcon, { backgroundColor: theme.colors.primary + "18" }]}>
                          <Icon name="clock" size={13} color={theme.colors.primary} />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.chargesLabel}>Hourly Rate</Text>
                          <Text style={styles.chargesSub}>Rate set by this provider</Text>
                        </View>
                        <Text style={[styles.chargesAmt, { color: theme.colors.primary }]}>
                          Rs. {providerRateNum.toLocaleString()}/hr
                        </Text>
                      </View>
                      <View style={styles.chargesNote}>
                        <Icon name="info" size={12} color={theme.colors.textMuted} />
                        <Text style={styles.chargesNoteText}>
                          Hourly rate applies to actual work time only. Your offer below is a per-hour labor/service rate, not the full job price.
                        </Text>
                      </View>
                    </View>
                  );
                }
                return (
                  <View style={styles.chargesCard}>
                    <Text style={styles.chargesTitle}>Provider Rate</Text>
                    <View style={styles.chargesNote}>
                      <Icon name="alert-triangle" size={12} color={theme.colors.warning} />
                      <Text style={styles.chargesNoteText}>
                        This provider hasn&apos;t set an hourly rate yet. Please contact Athoo support or choose another provider.
                      </Text>
                    </View>
                  </View>
                );
              }
              return (
                <View style={styles.chargesCard}>
                  <Text style={styles.chargesTitle}>Provider Rates</Text>
                  <View style={styles.chargesNote}>
                    <Icon name="info" size={12} color={theme.colors.textMuted} />
                    <Text style={styles.chargesNoteText}>
                      Each provider sets their own hourly rate. You&apos;ll see every provider&apos;s rate when they respond to your request.
                    </Text>
                  </View>
                </View>
              );
            })()}

            <Text style={styles.heading}>Set your per-hour offer rate</Text>
            <Text style={styles.sub}>Enter the hourly labor/service rate only. Do not enter the full service total here. Final invoice = hourly rate × actual job time + travel charges.</Text>

            <View style={styles.offerWrap}>
              <Text style={styles.rsSign}>Rs.</Text>
              <TextInput
                style={styles.offerInput}
                value={offerHourlyRate}
                maxLength={8}
                onChangeText={(v) => { setOfferHourlyRate(v.replace(/[^0-9]/g, "")); if (appliedPromo) { setAppliedPromo(null); setPromoError("Price changed. Apply the promo again."); } }}
                placeholder="0"
                placeholderTextColor={theme.colors.textMuted}
                keyboardType="numeric"
                returnKeyType="done"
              />
            </View>

            <View style={styles.quickRow}>
              {Array.from(new Set([getCategorySuggestedHourlyRate(), 500, 1000, 1500, 2000, 3000, 5000].filter(Boolean))).map((p) => (
                <Pressable
                  key={p}
                  style={[styles.quickChip, offerHourlyRate === String(p) && styles.quickChipActive]}
                  onPress={() => { setOfferHourlyRate(String(p)); if (appliedPromo) { setAppliedPromo(null); setPromoError("Price changed. Apply the promo again."); } }}
                >
                  <Text style={[styles.quickText, offerHourlyRate === String(p) && styles.quickTextActive]}>
                    Rs. {p.toLocaleString()}
                  </Text>
                </Pressable>
              ))}
              <Pressable
                style={[styles.quickChip, offerHourlyRate === "" && styles.quickChipActive]}
                onPress={() => { setOfferHourlyRate(""); if (appliedPromo) { setAppliedPromo(null); setPromoError("Price changed. Apply the promo again."); } }}
              >
                <Text style={[styles.quickText, offerHourlyRate === "" && styles.quickTextActive]}>Open Hourly Rate</Text>
              </Pressable>
            </View>

            {/* Travelling Charges */}
            <Text style={[styles.fieldLabel, { marginTop: 18 }]}>Travelling Charges / Call-out Fee</Text>
            <Text style={styles.fieldHint}>Default Rs. 500. Provider can accept it or send a different travel counter.</Text>
            <View style={styles.offerWrap}>
              <Text style={styles.rsSign}>Rs.</Text>
              <TextInput
                style={styles.offerInput}
                value={travelCharge}
                maxLength={7}
                onChangeText={(v) => { setTravelCharge(v.replace(/[^0-9]/g, "")); if (appliedPromo) { setAppliedPromo(null); setPromoError("Travel charge changed. Apply the promo again."); } }}
                placeholder="0"
                placeholderTextColor={theme.colors.textMuted}
                keyboardType="numeric"
                returnKeyType="done"
              />
            </View>
            <View style={styles.quickRow}>
              {[0, 100, 150, 200, 300, 500].map((p) => (
                <Pressable
                  key={p}
                  style={[styles.quickChip, travelCharge === String(p) && styles.quickChipActive]}
                  onPress={() => { setTravelCharge(String(p)); if (appliedPromo) { setAppliedPromo(null); setPromoError("Travel charge changed. Apply the promo again."); } }}
                >
                  <Text style={[styles.quickText, travelCharge === String(p) && styles.quickTextActive]}>
                    {p === 0 ? "Free" : `Rs. ${p}`}
                  </Text>
                </Pressable>
              ))}
            </View>

            <View style={styles.promoSection}>
              <Text style={styles.fieldLabel}>Promo Code <Text style={styles.optionalTag}>(optional)</Text></Text>
              <View style={styles.promoRow}>
                <TextInput
                  style={[styles.promoInput, appliedPromo ? styles.promoInputApplied : null]}
                  value={promoCode}
                  onChangeText={(v) => {
                    setPromoCode(v.toUpperCase());
                    setPromoError("");
                    setAppliedPromo(null);
                  }}
                  placeholder="Enter promo code"
                  placeholderTextColor={theme.colors.textMuted}
                  autoCapitalize="characters"
                  returnKeyType="done"
                  onSubmitEditing={validatePromo}
                  editable={!appliedPromo}
                />
                {appliedPromo ? (
                  <Pressable
                    style={styles.promoRemoveBtn}
                    onPress={() => { setAppliedPromo(null); setPromoCode(""); setPromoError(""); }}
                  >
                    <Icon name="x" size={16} color={theme.colors.danger} />
                  </Pressable>
                ) : (
                  <Pressable
                    style={[styles.promoBtn, (!promoCode.trim() || promoValidating) && styles.btnDisabled]}
                    onPress={validatePromo}
                    disabled={!promoCode.trim() || promoValidating}
                  >
                    {promoValidating
                      ? <ActivityIndicator size="small" color={theme.colors.onBrand} />
                      : <Text style={styles.promoBtnText}>Apply</Text>
                    }
                  </Pressable>
                )}
              </View>
              {appliedPromo && (
                <View style={styles.promoSuccess}>
                  <Icon name="check-circle" size={15} color={theme.colors.success} />
                  <Text style={styles.promoSuccessText}>
                    {appliedPromo.estimatedDiscount > 0
                      ? `Estimated savings Rs. ${appliedPromo.estimatedDiscount.toLocaleString()}`
                      : appliedPromo.minBookingValue > 0
                        ? `Promo applies on a final bill of Rs. ${appliedPromo.minBookingValue.toLocaleString()} or more`
                        : "Promo attached. Savings will be calculated on the final bill."}
                    {appliedPromo.description ? `  · ${appliedPromo.description}` : ""}
                  </Text>
                </View>
              )}
              {promoError ? (
                <View style={styles.promoErrorRow}>
                  <Icon name="alert-circle" size={13} color={theme.colors.danger} />
                  <Text style={styles.promoErrorText}>{promoError}</Text>
                </View>
              ) : null}
            </View>

            <BookingPriceSummary
              hourlyRate={offerHourlyRate ? Number(offerHourlyRate) : 0}
              travelCharge={Number(travelCharge || 0)}
              discount={appliedPromo?.estimatedDiscount || 0}
              openOffer={!offerHourlyRate}
              title={isDirectBooking ? "Estimated booking total" : "Your broadcast offer"}
              testID="customer-booking-price-summary"
            />

            <View style={styles.summaryCard}>
              <Text style={styles.summaryTitle}>Booking Summary</Text>
              {[
                { icon: "tool", label: "Service", val: selectedCategory?.name ?? "" },
                { icon: "map-pin", label: "Address", val: address },
                { icon: "calendar", label: "When", val: `${selectedDate} · ${selectedTime}` },
                {
                  icon: "dollar-sign",
                  label: "Offer",
                  val: offerHourlyRate ? `Rs. ${parseInt(offerHourlyRate).toLocaleString()}` : "Open (let providers quote)",
                  highlight: !!offerHourlyRate,
                },
              ].map((row) => (
                <View key={row.label} style={styles.summaryRow}>
                  <Icon name={row.icon as any} size={13} color={theme.colors.primary} />
                  <Text style={styles.summaryLbl}>{row.label}</Text>
                  <Text style={[styles.summaryVal, row.highlight && { color: theme.colors.secondary, fontWeight: "800" }]} numberOfLines={2}>
                    {row.val}
                  </Text>
                </View>
              ))}
              {description.trim() && (
                <View style={styles.summaryRow}>
                  <Icon name="file-text" size={13} color={theme.colors.primary} />
                  <Text style={styles.summaryLbl}>Details</Text>
                  <Text style={styles.summaryVal} numberOfLines={2}>{description}</Text>
                </View>
              )}
              {videoUri && (
                <View style={styles.summaryRow}>
                  <Icon name="video" size={13} color={theme.colors.success} />
                  <Text style={styles.summaryLbl}>Video</Text>
                  <Text style={[styles.summaryVal, { color: theme.colors.success }]}>Attached</Text>
                </View>
              )}
              {appliedPromo && (
                <View style={styles.summaryRow}>
                  <Icon name="tag" size={13} color={theme.colors.success} />
                  <Text style={styles.summaryLbl}>Promo</Text>
                  <Text style={[styles.summaryVal, { color: theme.colors.success, fontWeight: "800" }]}>
                    {appliedPromo.code}{appliedPromo.estimatedDiscount > 0
                      ? ` · estimated Rs. ${appliedPromo.estimatedDiscount.toLocaleString()} off` : ""}
                  </Text>
                </View>
              )}
            </View>

            <View style={styles.noteBox}>
              <Icon name="info" size={13} color={theme.colors.primary} />
              <Text style={styles.noteText}>
                Nearby {selectedCategory?.name}s can accept your exact offer immediately. If a provider counters, you can accept or reject it. Once one provider is confirmed, the job disappears for everyone else.
              </Text>
            </View>
          </View>
        )}
      </ScrollView>

      <View style={[styles.bottomBar, { paddingBottom: insets.bottom + 14 }]}>
        {step < STEPS.length - 1 ? (
          <Pressable
            style={[styles.primaryBtn, !canProceed() && styles.btnDisabled]}
            onPress={() => canProceed() && setStep(step + 1)}
            disabled={!canProceed()}
          >
            <Text style={styles.btnText}>Continue</Text>
            <Icon name="arrow-right" size={18} color={theme.colors.onBrand} />
          </Pressable>
        ) : (
          <Pressable
            style={[styles.broadcastBtn, submitting && styles.btnDisabled]}
            onPress={handleSubmit}
            disabled={submitting}
          >
            {submitting ? (
              <>
                <ActivityIndicator size="small" color={theme.colors.onBrand} />
                <Text style={styles.btnText}>{uploadingVideo ? `Uploading video ${videoUploadProgress?.percent ?? 0}%` : isDirectBooking ? "Booking..." : "Broadcasting..."}</Text>
              </>
            ) : (
              <>
                <Icon name="send" size={18} color={theme.colors.onBrand} />
                <Text style={styles.btnText}>{isDirectBooking ? "Send Booking Request" : "Broadcast Request"}</Text>
              </>
            )}
          </Pressable>
        )}
      </View>

      {showMaterialsDisclaimer ? (
        <View style={liveConsentStyles.backdrop}>
          <View style={[liveConsentStyles.card, { maxHeight: "85%" }]}>
            <View style={[liveConsentStyles.iconBox, { backgroundColor: theme.colors.warning }]}>
              <Icon name="alert-triangle" size={22} color={theme.colors.onBrand} />
            </View>
            <Text style={liveConsentStyles.title}>Important Notice</Text>
            <ScrollView style={{ maxHeight: 280 }} showsVerticalScrollIndicator={false}>
              <Text style={[liveConsentStyles.body, { marginBottom: 8 }]}>
                The service price displayed on Athoo covers <Text style={{ fontWeight: "700" }}>service/labor charges only</Text>.
              </Text>
              <Text style={[liveConsentStyles.body, { marginBottom: 8 }]}>
                Materials, spare parts, replacement components, accessories, consumables, gas refilling, wiring, plumbing parts, paint, hardware, and other items are <Text style={{ fontWeight: "700" }}>not included</Text> in the service price unless explicitly stated.
              </Text>
              <Text style={[liveConsentStyles.body, { marginBottom: 8 }]}>
                If additional materials are required, the customer and provider may discuss and arrange them <Text style={{ fontWeight: "700" }}>directly</Text>.
              </Text>
              <Text style={liveConsentStyles.body}>
                Any agreement, purchase, warranty, quality, quantity, pricing, payment, refund, replacement, or dispute relating to materials is <Text style={{ fontWeight: "700" }}>solely between the customer and the provider</Text>. Athoo is not responsible for any material-related transactions or disputes.
              </Text>
            </ScrollView>
            <Pressable
              style={[
                styles.materialsCheckRow,
                materialsAccepted && styles.materialsCheckRowActive,
              ]}
              onPress={() => setMaterialsAccepted(!materialsAccepted)}
            >
              <View style={[styles.materialsCheckbox, materialsAccepted && styles.materialsCheckboxChecked]}>
                {materialsAccepted && <Icon name="check" size={12} color={theme.colors.onBrand} />}
              </View>
              <Text style={styles.materialsCheckLabel}>I Understand and Agree</Text>
            </Pressable>
            <View style={liveConsentStyles.row}>
              <Pressable onPress={declineMaterialsDisclaimer} style={[liveConsentStyles.btn, liveConsentStyles.btnGhost]}>
                <Text style={liveConsentStyles.btnGhostText}>Cancel</Text>
              </Pressable>
              <Pressable
                onPress={materialsAccepted ? acceptMaterialsDisclaimer : undefined}
                style={[liveConsentStyles.btn, liveConsentStyles.btnPrimary, !materialsAccepted && styles.btnDisabled]}
              >
                <Text style={liveConsentStyles.btnPrimaryText}>Proceed</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {showLiveConsent ? (
        <View style={liveConsentStyles.backdrop}>
          <View style={liveConsentStyles.card}>
            <View style={liveConsentStyles.iconBox}>
              <Icon name="map-pin" size={22} color={theme.colors.onBrand} />
            </View>
            <Text style={liveConsentStyles.title}>Share live location with the provider?</Text>
            <Text style={liveConsentStyles.body}>
              While your booking is active, ATHOO shares your live location with the assigned provider so they can find you and so you can both see each other on the map. Sharing stops automatically when the job ends or is cancelled.
            </Text>
            <Text style={liveConsentStyles.body}>
              We only ask this once. You can revoke location access at any time from your device Settings.
            </Text>
            <View style={liveConsentStyles.row}>
              <Pressable onPress={declineLiveConsent} style={[liveConsentStyles.btn, liveConsentStyles.btnGhost]}>
                <Text style={liveConsentStyles.btnGhostText}>Not now</Text>
              </Pressable>
              <Pressable onPress={acceptLiveConsent} style={[liveConsentStyles.btn, liveConsentStyles.btnPrimary]}>
                <Text style={liveConsentStyles.btnPrimaryText}>Allow & continue</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const createLiveConsentStyles = (theme: AthooTheme) => StyleSheet.create({
  backdrop: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, backgroundColor: theme.colors.overlay, padding: 20, justifyContent: "center", zIndex: 200 },
  card: { backgroundColor: theme.colors.elevated, borderRadius: theme.radius.xl, padding: 22, gap: 12, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, ...theme.shadows.md },
  iconBox: { width: 48, height: 48, borderRadius: theme.radius.md, backgroundColor: theme.colors.primary, alignItems: "center", justifyContent: "center" },
  title: { ...theme.typography.h2, color: theme.colors.text },
  body: { ...theme.typography.body, color: theme.colors.textSecondary },
  row: { flexDirection: "row", gap: 10, marginTop: 6 },
  btn: { flex: 1, minHeight: redesign.control.standardHeight, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center", paddingHorizontal: 14 },
  btnPrimary: { backgroundColor: theme.colors.primary },
  btnPrimaryText: { color: theme.colors.onBrand, ...theme.typography.label },
  btnGhost: { borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
  btnGhostText: { color: theme.colors.textSecondary, ...theme.typography.label },
});

const createStyles = (theme: AthooTheme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  repeatNotice: { flexDirection: "row", alignItems: "flex-start", gap: 8, marginHorizontal: redesign.layout.horizontalPadding, marginTop: 10, padding: 12, borderRadius: theme.radius.md, backgroundColor: theme.colors.infoSoft, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.primary + "30" },
  repeatNoticeText: { flex: 1, color: theme.colors.textSecondary, ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily },

  successWrap: { alignItems: "center", justifyContent: "center", padding: 32 },
  uploadProgressWrap: { width: "100%", gap: 8, marginTop: 12 },
  uploadProgressTrack: { height: 8, borderRadius: theme.radius.pill, backgroundColor: theme.colors.border, overflow: "hidden" },
  uploadProgressFill: { height: "100%", borderRadius: theme.radius.pill, backgroundColor: theme.colors.primary },
  uploadProgressText: { ...theme.typography.caption, color: theme.colors.textSecondary, textAlign: "center", fontFamily: theme.typography.label.fontFamily },
  successCircle: {
    width: 100, height: 100, borderRadius: theme.radius.pill,
    backgroundColor: theme.colors.success, alignItems: "center", justifyContent: "center", marginBottom: 20,
    ...theme.shadows.md,
  },
  successTitle: { ...theme.typography.h1, color: theme.colors.text, textAlign: "center" },
  successSub: { ...theme.typography.body, color: theme.colors.textSecondary, textAlign: "center", marginTop: 8 },
  viewResponsesBtn: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10,
    backgroundColor: theme.colors.primary, borderRadius: theme.radius.md, minHeight: redesign.control.standardHeight, paddingHorizontal: 24,
    marginTop: 24, width: "100%", ...theme.shadows.sm,
  },
  homeBtn: { alignItems: "center", justifyContent: "center", minHeight: redesign.control.standardHeight, marginTop: 8, width: "100%" },
  homeBtnText: { ...theme.typography.label, color: theme.colors.textSecondary },

  header: {
    backgroundColor: theme.colors.surface, paddingHorizontal: redesign.layout.horizontalPadding, paddingTop: 12, paddingBottom: 12,
    flexDirection: "row", alignItems: "center", gap: 12,
    borderBottomWidth: redesign.visual.cardBorderWidth, borderBottomColor: theme.colors.border,
    ...theme.shadows.sm,
  },
  backBtn: {
    width: redesign.control.iconButtonSize, height: redesign.control.iconButtonSize, borderRadius: theme.radius.md, backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center", justifyContent: "center", borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border,
  },
  headerTitle: { ...theme.typography.h3, color: theme.colors.text },
  headerSub: { ...theme.typography.caption, color: theme.colors.textMuted, marginTop: 1 },
  dots: { flexDirection: "row", gap: 5 },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.border },
  dotActive: { backgroundColor: theme.colors.primary, width: 20 },
  dotDone: { backgroundColor: theme.colors.primary + "60" },

  section: { paddingHorizontal: redesign.layout.horizontalPadding, paddingTop: 16, paddingBottom: 16, gap: 12 },
  heading: { ...theme.typography.h2, color: theme.colors.text, letterSpacing: -0.25 },
  sub: { ...theme.typography.body, color: theme.colors.textSecondary, marginTop: -6 },

  grid: { flexDirection: "row", flexWrap: "wrap", gap: 10},
  catCard: {
    width: "47%", backgroundColor: theme.colors.surface, borderRadius: theme.radius.lg, padding: 13,
    borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, gap: 8, alignItems: "flex-start",
    ...theme.shadows.sm,
  },
  catCardActive: {
    borderColor: theme.colors.primary + "70",
    backgroundColor: theme.colors.infoSoft,
  },
  catIcon: { width: 42, height: 42, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center" },
  catName: { ...theme.typography.label, color: theme.colors.text },
  catDesc: { ...theme.typography.caption, color: theme.colors.textMuted },

  searchBar: {
    flexDirection: "row", alignItems: "center", gap: 10,
    backgroundColor: theme.colors.input, borderRadius: theme.radius.md, borderWidth: redesign.visual.inputBorderWidth,
    borderColor: theme.colors.primary + "50", paddingHorizontal: 12, minHeight: redesign.control.standardHeight,
  },
  searchInput: { flex: 1, ...theme.typography.body, color: theme.colors.text, paddingVertical: 0 },

  suggestBox: {
    backgroundColor: theme.colors.elevated, borderRadius: theme.radius.lg, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border,
    overflow: "hidden", marginTop: -4, ...theme.shadows.sm,
  },
  suggestRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, minHeight: redesign.control.standardHeight, paddingVertical: 10 },
  suggestRowTyped: { backgroundColor: theme.colors.surface },
  suggestBorder: { borderBottomWidth: redesign.visual.cardBorderWidth, borderBottomColor: theme.colors.border },
  suggestText: { flex: 1, ...theme.typography.body, color: theme.colors.text },
  suggestTextTyped: { color: theme.colors.textSecondary, fontStyle: "italic" },
  suggestTypedHint: { fontSize: 10, color: theme.colors.textSecondary, marginBottom: 1, textTransform: "uppercase", letterSpacing: 0.4 },

  detectBtn: {
    flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start",
    backgroundColor: theme.colors.infoSoft, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.primary + "30",
    borderRadius: theme.radius.md, paddingHorizontal: 12, minHeight: redesign.control.compactHeight,
  },
  detectText: { ...theme.typography.label, color: theme.colors.primary },

  savedSection: { marginBottom: 12 },
  savedLabel: { fontSize: 12, fontWeight: "700", color: theme.colors.textMuted, marginBottom: 8, textTransform: "uppercase", letterSpacing: 0.5 },
  savedChip: {
    flexDirection: "row", alignItems: "center", gap: 6,
    backgroundColor: theme.colors.infoSoft, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.primary + "30",
    borderRadius: theme.radius.pill, paddingHorizontal: 11, minHeight: 34, maxWidth: 200,
  },
  savedChipActive: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
  savedChipText: { fontSize: 12, fontWeight: "600", color: theme.colors.primary },
  savedChipTextActive: { color: theme.colors.onBrand },

  mapCard: {
    borderRadius: theme.radius.lg, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.primary + "35",
    backgroundColor: theme.colors.surface, overflow: "hidden", ...theme.shadows.sm,
  },
  mapCardHeader: {
    flexDirection: "row", alignItems: "center", gap: 7,
    paddingHorizontal: 14, paddingTop: 12, paddingBottom: 2,
  },
  mapCardTitle: { fontSize: 13, fontWeight: "700", color: theme.colors.primary },
  mapCardHint: {
    fontSize: 11, color: theme.colors.textMuted, paddingHorizontal: 14, paddingBottom: 8,
  },
  mapWrap: { height: 180, marginHorizontal: 0 },
  map: { flex: 1 },

  addrPreview: {
    flexDirection: "row", alignItems: "flex-start", gap: 10,
    backgroundColor: theme.colors.success + "10", padding: 12,
    borderTopWidth: 1, borderTopColor: theme.colors.success + "30",
  },
  addrPreviewNoMap: {
    flexDirection: "row", alignItems: "flex-start", gap: 10,
    backgroundColor: theme.colors.warningSoft, borderRadius: theme.radius.md, padding: 12,
    borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.warning + "30",
  },
  addrLabel: { fontSize: 11, color: theme.colors.textMuted, fontWeight: "600" },
  addrText: { fontSize: 13, color: theme.colors.text, lineHeight: 18, marginTop: 2 },
  coordsText: { fontSize: 11, color: theme.colors.textMuted, marginTop: 3, fontFamily: Platform.OS === "ios" ? "Courier" : "monospace" },
  addrHintText: { fontSize: 11, color: theme.colors.warning, marginTop: 4, lineHeight: 15 },
  gpsPill: {
    flexDirection: "row", alignItems: "center", gap: 3,
    backgroundColor: theme.colors.primary + "15", borderRadius: 8, paddingHorizontal: 6, paddingVertical: 3,
  },
  gpsPillText: { fontSize: 10, fontWeight: "700", color: theme.colors.primary },

  manualCard: {
    borderRadius: theme.radius.lg, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.secondary + "40",
    backgroundColor: theme.colors.surface, padding: 12, gap: 8, ...theme.shadows.sm,
  },
  manualCardHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  manualCardTitle: { fontSize: 13, fontWeight: "700", color: theme.colors.secondary },
  manualCardHint: { fontSize: 11, color: theme.colors.textMuted, lineHeight: 16, marginTop: -4 },
  manualInput: {
    backgroundColor: theme.colors.input, borderRadius: theme.radius.md, borderWidth: redesign.visual.inputBorderWidth,
    borderColor: theme.colors.border, paddingHorizontal: 12, minHeight: redesign.control.standardHeight,
    ...theme.typography.body, color: theme.colors.text,
  },
  cityOnlyWarn: {
    flexDirection: "row", alignItems: "flex-start", gap: 6,
    backgroundColor: theme.colors.warning + "12", borderRadius: 8, padding: 8,
    borderWidth: 1, borderColor: theme.colors.warning + "40",
  },
  cityOnlyWarnText: { flex: 1, fontSize: 11, color: theme.colors.warning, lineHeight: 16, fontWeight: "600" },

  textAreaWrap: {
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.lg, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, padding: 12,
    ...theme.shadows.sm,
  },
  textArea: { ...theme.typography.body, color: theme.colors.text, minHeight: 104, textAlignVertical: "top" },

  fieldLabel: { ...theme.typography.label, color: theme.colors.text },
  fieldHint: { ...theme.typography.caption, color: theme.colors.textMuted, marginTop: -6 },

  videoChosen: {
    flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: theme.colors.successSoft,
    borderRadius: theme.radius.md, padding: 14, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.success + "30",
  },
  videoChosenText: { flex: 1, ...theme.typography.label, color: theme.colors.success },
  videoBtns: { flexDirection: "row", gap: 12 },
  videoBtn: {
    flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
    backgroundColor: theme.colors.surface, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, borderRadius: theme.radius.md,
    minHeight: redesign.control.standardHeight, ...theme.shadows.sm,
  },
  videoBtnText: { ...theme.typography.label, color: theme.colors.primary },

  dateCard: {
    width: 68, minHeight: 78, alignItems: "center", justifyContent: "center", padding: 10, borderRadius: theme.radius.lg,
    backgroundColor: theme.colors.surface, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border,
    ...theme.shadows.sm,
  },
  dateCardActive: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
  dayLbl: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, color: theme.colors.textSecondary, textTransform: "uppercase" },
  dateNum: { ...theme.typography.h2, color: theme.colors.text, marginTop: 2 },
  monthLbl: { ...theme.typography.caption, color: theme.colors.textMuted },
  dateActiveText: { color: theme.colors.onBrand },

  chargesCard: {
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.lg, borderWidth: redesign.visual.cardBorderWidth,
    borderColor: theme.colors.border, overflow: "hidden", ...theme.shadows.sm,
  },
  chargesTitle: {
    ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, color: theme.colors.textMuted, textTransform: "uppercase",
    letterSpacing: 0.8, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 4,
  },
  chargesRow: {
    flexDirection: "row", alignItems: "center", gap: 10,
    paddingHorizontal: 14, paddingVertical: 10,
    borderBottomWidth: redesign.visual.cardBorderWidth, borderBottomColor: theme.colors.border,
  },
  chargesIcon: {
    width: 32, height: 32, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center",
  },
  chargesLabel: { ...theme.typography.label, color: theme.colors.text },
  chargesSub: { ...theme.typography.caption, color: theme.colors.textMuted, marginTop: 1 },
  chargesAmt: { ...theme.typography.h3 },
  chargesNote: {
    flexDirection: "row", alignItems: "flex-start", gap: 8,
    backgroundColor: theme.colors.surfaceAlt, paddingHorizontal: 14, paddingVertical: 10,
  },
  chargesNoteText: { flex: 1, ...theme.typography.caption, color: theme.colors.textMuted },

  offerWrap: {
    flexDirection: "row", alignItems: "center", backgroundColor: theme.colors.input,
    borderRadius: theme.radius.lg, borderWidth: redesign.visual.inputBorderWidth, borderColor: theme.colors.primary, paddingHorizontal: 16, minHeight: redesign.control.largeHeight, gap: 8,
  },
  rsSign: { ...theme.typography.h2, color: theme.colors.primary },
  offerInput: { flex: 1, ...theme.typography.h1, color: theme.colors.text, paddingVertical: 8 },

  promoSection: { gap: 8 },
  optionalTag: { ...theme.typography.caption, color: theme.colors.textMuted },
  promoRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  promoInput: {
    flex: 1, backgroundColor: theme.colors.input, borderRadius: theme.radius.md, borderWidth: redesign.visual.inputBorderWidth,
    borderColor: theme.colors.border, paddingHorizontal: 14, minHeight: redesign.control.standardHeight,
    ...theme.typography.label, color: theme.colors.text, letterSpacing: 1,
  },
  promoInputApplied: { borderColor: theme.colors.success, backgroundColor: theme.colors.successSoft },
  promoBtn: {
    backgroundColor: theme.colors.primary, borderRadius: theme.radius.md, paddingHorizontal: 18, minHeight: redesign.control.standardHeight, justifyContent: "center",
  },
  promoBtnText: { ...theme.typography.label, color: theme.colors.onBrand },
  promoRemoveBtn: {
    width: redesign.control.iconButtonSize, height: redesign.control.iconButtonSize, borderRadius: theme.radius.md, backgroundColor: theme.colors.dangerSoft,
    alignItems: "center", justifyContent: "center", borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.danger + "30",
  },
  promoSuccess: {
    flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: theme.colors.successSoft,
    borderRadius: theme.radius.md, padding: 10, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.success + "30",
  },
  promoSuccessText: { flex: 1, ...theme.typography.caption, color: theme.colors.success, fontFamily: theme.typography.label.fontFamily },
  promoErrorRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  promoErrorText: { ...theme.typography.caption, color: theme.colors.danger, fontFamily: theme.typography.label.fontFamily },

  quickRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  quickChip: {
    paddingHorizontal: 11, minHeight: 34, borderRadius: theme.radius.pill, justifyContent: "center",
    backgroundColor: theme.colors.surfaceAlt, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border,
  },
  quickChipActive: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
  quickText: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily, color: theme.colors.textSecondary },
  quickTextActive: { color: theme.colors.onBrand },

  summaryCard: {
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.lg, padding: 14, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border,
    ...theme.shadows.sm,
  },
  summaryTitle: { ...theme.typography.h3, color: theme.colors.text, marginBottom: 12 },
  summaryRow: {
    flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 8,
    borderBottomWidth: redesign.visual.cardBorderWidth, borderBottomColor: theme.colors.border,
  },
  summaryLbl: { width: 56, ...theme.typography.caption, color: theme.colors.textMuted, fontFamily: theme.typography.label.fontFamily },
  summaryVal: { flex: 1, ...theme.typography.body, color: theme.colors.text },

  noteBox: {
    flexDirection: "row", alignItems: "flex-start", gap: 8, backgroundColor: theme.colors.infoSoft,
    borderRadius: theme.radius.md, padding: 12, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.primary + "25",
  },
  noteText: { flex: 1, ...theme.typography.caption, color: theme.colors.primary, fontFamily: theme.typography.label.fontFamily },

  materialsWarning: { padding: 12, backgroundColor: theme.colors.warningSoft, borderRadius: theme.radius.md, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.warning, gap: 8 },
  materialsWarningHeader: { flexDirection: "row" as const, alignItems: "center" as const, gap: 7 },
  materialsWarningTitle: { ...theme.typography.label, color: theme.colors.warning, flex: 1 },
  materialsWarningText: { ...theme.typography.body, color: theme.colors.warning },
  materialsCheckRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 10, padding: 12, borderRadius: theme.radius.md, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceAlt },
  materialsCheckRowActive: { borderColor: theme.colors.primary, backgroundColor: theme.colors.infoSoft },
  materialsCheckbox: { width: 22, height: 22, borderRadius: 6, borderWidth: 2, borderColor: theme.colors.border, alignItems: "center" as const, justifyContent: "center" as const },
  materialsCheckboxChecked: { borderColor: theme.colors.primary, backgroundColor: theme.colors.primary },
  materialsCheckLabel: { flex: 1, ...theme.typography.label, color: theme.colors.text },

  bottomBar: {
    position: "absolute", bottom: 0, left: 0, right: 0, backgroundColor: theme.colors.surface,
    paddingHorizontal: redesign.layout.horizontalPadding, paddingTop: 10,
    borderTopWidth: redesign.visual.cardBorderWidth, borderTopColor: theme.colors.border,
    ...theme.shadows.md,
  },
  primaryBtn: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10,
    backgroundColor: theme.colors.primary, borderRadius: theme.radius.md, minHeight: redesign.control.standardHeight, paddingHorizontal: 16,
  },
  broadcastBtn: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10,
    backgroundColor: theme.colors.secondary, borderRadius: theme.radius.md, minHeight: redesign.control.standardHeight, paddingHorizontal: 16,
  },
  btnDisabled: { opacity: redesign.visual.disabledOpacity },
  btnText: { fontSize: 16, fontWeight: "800", color: theme.colors.onBrand },
});
