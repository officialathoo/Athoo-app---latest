import { useVisibleImageIds } from "@/hooks/useVisibleImageIds";
import {
  AthooInteractiveMap,
  type AthooInteractiveMarker,
  type AthooMapCoordinate,
} from "@/components/maps/AthooInteractiveMap";
import { LocationSearchPicker, type LocationSelection, type SavedLocationOption } from "@/components/maps/LocationSearchPicker";
import { Icon } from "@/components/ui/Icon";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  AppState,
} from "react-native";
import { PrivateImage } from "@/services/storage";
import { hasUsableStreetDetail, isCoordinateAddress } from "@/services/addressDetails";
import { createLatestOperation } from "@/services/operationGate";
import { getProviderRouteMetricsBatch, resolveLocationAddress } from "@/services/maps";
import { openExternalMap, openExternalDirections } from "@/services/externalMaps";
import { getFastForegroundLocation } from "@/services/location";
import { canSelectCurrentFix, foregroundLocationMessage } from "@/services/fastForegroundFix";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AnimatedCard } from "@/components/ui/AnimatedCard";
import { ProviderCard } from "@/components/ui/ProviderCard";
import { Provider } from "@/data/services";
import { useCategories } from "@/context/CategoriesContext";
import { realtime } from "@/services/api";
import { useLang } from "@/context/LanguageContext";
import { api } from "@/services/api";
import { getDistanceKm } from "@/utils/distance";
import { matchingCategories, normalizeDiscoveryText, normalizeProviderRating, providerRecommendationScore } from "@/utils/discovery";
import { useTheme } from "@/context/ThemeContext";
import { useToast } from "@/context/ToastContext";
import type { AthooTheme } from "@/design/theme";
import { redesign } from "@/design/redesign";
import { getCategoryAppearance } from "@/utils/categoryAppearance";
import { apiErrorToMessage } from "@/lib/apiError";

// Only the "All Areas" sentinel is hardcoded here — actual city names are
// loaded live from /api/service-areas below so this list always matches the
// admin-managed, Pakistan-wide service_areas reference table.
const DEFAULT_CITIES = ["All Areas"];

type SearchFilters = {
  city: string;
  service: string | null;
  sort: "recommended" | "nearby" | "rating" | "jobs";
};

const DEFAULT_SEARCH_FILTERS: SearchFilters = {
  city: DEFAULT_CITIES[0],
  service: null,
  sort: "recommended",
};
const SEARCH_PROVIDERS_BACKGROUND_REFRESH_MS = 60_000;

type ExtendedProvider = Provider & {
  latitude?: number;
  longitude?: number;
  /** Real road-route distance returned by the configured routing provider. */
  distanceKm?: number;
  routeDurationMin?: number | null;
  routeSource?: string;
  routeStatus?: "pending" | "routed" | "unavailable";
  /** Internal prefilter only. Never display this straight-line approximation. */
  straightLineDistanceKm?: number;
};

function getInitials(name: string) {
  return name
    .split(" ")
    .slice(0, 2)
    .map((w) => w[0] || "")
    .join("")
    .toUpperCase();
}

function isValidMapCoord(latitude?: number, longitude?: number) {
  return typeof latitude === "number" && Number.isFinite(latitude) && latitude >= -90 && latitude <= 90 && typeof longitude === "number" && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}


export default function SearchScreen() {
  const { providerId, providerRate, pickAddress } = useLocalSearchParams<{ providerId?: string; providerRate?: string; pickAddress?: string }>();
  const { t, isUrdu, translate: tr, textAlign, writingDirection } = useLang();
  const { theme } = useTheme();
  const { showError } = useToast();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { visibleImageIds, viewabilityConfig, onViewableItemsChanged } = useVisibleImageIds();
  const localizedText = { textAlign, writingDirection } as const;
  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === "web" ? 67 : insets.top;
  const { categories, getCategoryBySlug } = useCategories();

  const [cities, setCities] = useState<string[]>(DEFAULT_CITIES);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState(DEFAULT_SEARCH_FILTERS);
  const [draftFilters, setDraftFilters] = useState<SearchFilters | null>(null);
  const { city: selectedCity, service: selectedService, sort: sortBy } = filters;
  const hasActiveFilters = selectedCity !== DEFAULT_SEARCH_FILTERS.city || selectedService !== null || sortBy !== "recommended";
  const [showMap, setShowMap] = useState(false);

  const [allProviders, setAllProviders] = useState<ExtendedProvider[]>([]);
  const [userLat, setUserLat] = useState<number | undefined>(undefined);
  const [userLng, setUserLng] = useState<number | undefined>(undefined);
  const [liveGpsCoordinate, setLiveGpsCoordinate] = useState<AthooMapCoordinate | null>(null);
  const [locating, setLocating] = useState(false);
  const lastGpsFixAt = useRef(0);
  const lastGpsAttemptAt = useRef(0);
  const gpsOperation = useRef(createLatestOperation()).current;
  const gpsRequestInFlight = useRef(false);
  const [locationAccuracyMeters, setLocationAccuracyMeters] = useState<number | null>(null);
  const [locationError, setLocationError] = useState("");
  const [loadingProviders, setLoadingProviders] = useState(true);
  const [providerLoadError, setProviderLoadError] = useState("");
  const providerLoadRequestInFlightRef = useRef(false);
  const providersLoadedRef = useRef(false);
  const providersLastLoadedAtRef = useRef(0);
  const [selectedProvider, setSelectedProvider] = useState<ExtendedProvider | null>(null);

  const [pickedLocation, setPickedLocation] = useState<{
    latitude: number;
    longitude: number;
  } | null>(null);
  const [pickedAddress, setPickedAddress] = useState("");
  const [pickedLocationSource, setPickedLocationSource] = useState<LocationSelection["source"] | null>(null);
  const [resolvingAddress, setResolvingAddress] = useState(false);
  const addressOperation = useRef(createLatestOperation()).current;
  const [mapFocusTarget, setMapFocusTarget] = useState<"location" | "provider">("location");
  useEffect(() => () => { addressOperation.cancel(); gpsOperation.cancel(); }, [addressOperation, gpsOperation]);
  const selectionRef = useRef({ pickedLocation, pickedLocationSource });
  selectionRef.current = { pickedLocation, pickedLocationSource };
  const [locationPickerVisible, setLocationPickerVisible] = useState(false);
  const [savedLocations, setSavedLocations] = useState<SavedLocationOption[]>([]);

  const loadServiceAreas = useCallback(() => {
    api.getActiveServiceAreas()
      .then(d => {
        if (d.areas?.length) {
          const names = ["All Areas", ...d.areas.filter((a: any) => a.isActive !== false).map((a) => a.name)];
          setCities(names);
          setFilters((current) => names.includes(current.city) ? current : { ...current, city: DEFAULT_SEARCH_FILTERS.city });
          setDraftFilters((current) => !current || names.includes(current.city) ? current : { ...current, city: DEFAULT_SEARCH_FILTERS.city });
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadServiceAreas();
    const off = realtime.on((msg) => {
      const payload = (msg.payload || {}) as Record<string, unknown>;
      if (msg.type === "admin:event" && payload.resource === "service-areas") {
        loadServiceAreas();
      }
      if (msg.type === "admin:event" && payload.resource === "providers" && typeof payload.providerId === "string") {
        setAllProviders((current) => current.map((provider) => provider.id === payload.providerId
          ? {
              ...provider,
              ...(typeof payload.ratePerHour === "number" ? { ratePerHour: payload.ratePerHour } : {}),
              ...(Array.isArray(payload.services) ? { services: payload.services.map(String) } : {}),
            }
          : provider));
      }
    });
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") loadServiceAreas();
    });
    return () => { off(); sub.remove(); };
  }, [loadServiceAreas]);

  useEffect(() => {
    let active = true;
    api.getAddresses()
      .then((response) => {
        if (!active || !Array.isArray(response?.addresses)) return;
        setSavedLocations(response.addresses.map((address: any) => ({
          id: String(address.id),
          label: String(address.label || tr("Saved address")),
          address: String(address.address || ""),
          latitude: address.latitude == null ? null : Number(address.latitude),
          longitude: address.longitude == null ? null : Number(address.longitude),
        })));
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [tr]);

  useFocusEffect(
    useCallback(() => {
      if (pickAddress === "1" || !!providerId) {
        setShowMap(true);
      }
    }, [pickAddress, providerId])
  );

  const handleLocateMe = async (notifyOnFailure = false) => {
    if (Platform.OS === "web" || gpsRequestInFlight.current) return;
    gpsRequestInFlight.current = true;
    lastGpsAttemptAt.current = Date.now();
    const operation = gpsOperation.begin();
    setLocating(true);
    if (notifyOnFailure) setLocationError("");
    try {
      const result = await getFastForegroundLocation({
        timeoutMs: 7_000,
        maxCacheAgeMs: 0,
        requiredAccuracy: 60,
        maximumAcceptedAccuracy: 200,
        freshAccuracy: "high",
        fastAcquisition: true,
        signal: operation.signal,
        preferFresh: true,
        requireFresh: true,
        rationaleTitle: tr("Location permission"),
        rationaleBody: tr("Athoo uses your live location to show nearby providers and choose the service address."),
      });
      if (!operation.isCurrent()) return;
      const current = selectionRef.current;
      const preserveSelection = !notifyOnFailure && !!current.pickedLocation && current.pickedLocationSource !== "current";
      if (!result.location) {
        // A missing new GPS sample is not a reason to erase an existing
        // confirmed pin. Keep it, visibly identify it as the previous selection.
        const message = tr(foregroundLocationMessage(result.permission, result.stale));
        if (!preserveSelection) setLocationError(current.pickedLocation ? message + " " + tr("Your previous selected address is unchanged.") : message);
        if (notifyOnFailure) showError(tr("Location unavailable"), message);
        return;
      }
      lastGpsFixAt.current = Date.now();
      const coordinates = { latitude: result.location.latitude, longitude: result.location.longitude };
      setLiveGpsCoordinate(coordinates);
      setLocating(false);
      if (preserveSelection) return;
      setMapFocusTarget("location");
      setLocationAccuracyMeters(result.location.accuracy);
      if (!canSelectCurrentFix(result.location.accuracy)) {
        setLocationError(tr("Approximate GPS location is shown. Adjust the map pin or search for your service address.") +
          (current.pickedLocation ? " " + tr("Your previous selected address is unchanged.") : ""));
        return;
      }
      setLocationError("");
      setUserLat(coordinates.latitude);
      setUserLng(coordinates.longitude);
      setPickedLocation(coordinates);
      setPickedLocationSource("current");
      const addressRequest = addressOperation.begin();
      const resolved = await resolveAddressFromCoords(coordinates.latitude, coordinates.longitude, addressRequest, true);
      if (!operation.isCurrent() || !addressRequest.isCurrent()) return;
      if (!resolved || isCoordinateAddress(resolved)) {
        setLocationError(tr("GPS pin found. Street address is temporarily unavailable. You can confirm the pin and add the house or street details."));
      } else if (!hasUsableStreetDetail(resolved)) {
        setLocationError(tr("GPS pin found. Only the area is available from the map data. Add the house, street or landmark when booking."));
      }
    } catch {
      if (!operation.isCurrent()) return;
      setLocationError(tr("Location is temporarily unavailable. Retry or choose an address manually."));
    } finally {
      gpsRequestInFlight.current = false;
      if (operation.isCurrent()) setLocating(false);
    }
  };
  const locateMeRef = useRef(handleLocateMe);
  locateMeRef.current = handleLocateMe;
  useFocusEffect(
    useCallback(() => {
      const refreshGps = () => {
        if (Date.now() - Math.max(lastGpsFixAt.current, lastGpsAttemptAt.current) >= 60_000) void locateMeRef.current(false);
      };
      refreshGps();
      const appStateSubscription = AppState.addEventListener("change", state => {
        if (state === "active") refreshGps();
      });
      return () => { appStateSubscription.remove(); gpsOperation.cancel(); setLocating(false); };
    }, [gpsOperation])
  );

  const loadProviders = useCallback(async (
    mode: "initial" | "refresh" | "background" = "initial"
  ) => {
    if (providerLoadRequestInFlightRef.current) return;

    providerLoadRequestInFlightRef.current = true;
    if (!providersLoadedRef.current) {
      setLoadingProviders(true);
    }

    if (mode !== "background") {
      setProviderLoadError("");
    }

    try {
      const res = await api.getProviders();
      const raw = (res.providers as Provider[]) || [];

      const mapped: ExtendedProvider[] = raw.map((p) => {
        const rawLat = (p as any).latitude ?? (p as any).lat;
        const rawLng = (p as any).longitude ?? (p as any).lng;
        const parsedLat = typeof rawLat === "number" ? rawLat : typeof rawLat === "string" ? Number(rawLat) : NaN;
        const parsedLng = typeof rawLng === "number" ? rawLng : typeof rawLng === "string" ? Number(rawLng) : NaN;
        const hasRealCoords = isValidMapCoord(parsedLat, parsedLng);

        return {
          ...(p as ExtendedProvider),
          latitude: hasRealCoords ? parsedLat : undefined,
          longitude: hasRealCoords ? parsedLng : undefined,
          distanceKm: undefined,
          routeDurationMin: null,
          routeSource: undefined,
          routeStatus: hasRealCoords ? "unavailable" : undefined,
          straightLineDistanceKm: undefined,
        };
      });

      setAllProviders(mapped);
      providersLoadedRef.current = true;
      providersLastLoadedAtRef.current = Date.now();
      setProviderLoadError("");
    } catch (error) {
      setProviderLoadError(
        apiErrorToMessage(
          error,
          "We couldn't load providers. Please try again."
        )
      );
    } finally {
      providerLoadRequestInFlightRef.current = false;
      setLoadingProviders(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (!providersLoadedRef.current) {
        void loadProviders("initial");
        return;
      }

      if (
        Date.now() - providersLastLoadedAtRef.current >=
        SEARCH_PROVIDERS_BACKGROUND_REFRESH_MS
      ) {
        void loadProviders("background");
      }
    }, [loadProviders])
  );

  useEffect(() => {
    setAllProviders((current) =>
      current.map((provider) => {
        const hasProviderCoords = isValidMapCoord(provider.latitude, provider.longitude);
        const straightLineDistanceKm =
          hasProviderCoords && userLat !== undefined && userLng !== undefined
            ? getDistanceKm(userLat, userLng, provider.latitude!, provider.longitude!)
            : undefined;

        if (provider.straightLineDistanceKm === straightLineDistanceKm) {
          return provider;
        }

        return {
          ...provider,
          straightLineDistanceKm,
        };
      })
    );
  }, [userLat, userLng]);

  const categoryMatches = useMemo(() => matchingCategories(query, categories), [query, categories]);
  const inferredServiceSlugs = useMemo(() => new Set(categoryMatches.map((category) => category.slug)), [categoryMatches]);

  const filtered = useMemo(() => {
    const normalizedQuery = normalizeDiscoveryText(query);
    return allProviders.filter((p) => {
      const providerServices = (p.services || []).map((service) => getCategoryBySlug(service)).filter(Boolean);
      const providerSearchText = normalizeDiscoveryText([
        p.name,
        (p as any).location,
        (p as any).address,
        (p as any).city,
        ...providerServices.flatMap((category) => [category?.name, category?.nameUrdu, category?.description, ...(category?.searchKeywords || [])]),
      ].filter(Boolean).join(" "));

      const matchesQuery = !normalizedQuery || providerSearchText.includes(normalizedQuery) ||
        (p.services || []).some((service) => inferredServiceSlugs.has(service));
      const matchesService = !selectedService || (p.services || []).some((service) => getCategoryBySlug(service)?.slug === selectedService || service === selectedService);
      const locationText = normalizeDiscoveryText(`${(p as any).location || ""} ${(p as any).address || ""} ${(p as any).city || ""}`);
      const matchesCity = selectedCity === "All Areas" || locationText.includes(normalizeDiscoveryText(selectedCity));
      return matchesQuery && matchesService && matchesCity;
    });
  }, [allProviders, query, selectedService, selectedCity, getCategoryBySlug, inferredServiceSlugs]);
  const routeCandidateKey = useMemo(() => {
    if (sortBy !== "nearby" || userLat === undefined || userLng === undefined) return "";
    return filtered
      .filter((provider) => isValidMapCoord(provider.latitude, provider.longitude))
      .sort((a, b) =>
        (a.straightLineDistanceKm ?? Number.POSITIVE_INFINITY) -
        (b.straightLineDistanceKm ?? Number.POSITIVE_INFINITY),
      )
      .slice(0, 12)
      .map((provider) => provider.id)
      .join("|");
  }, [filtered, userLat, userLng, sortBy]);

  useEffect(() => {
    if (userLat === undefined || userLng === undefined || !routeCandidateKey) {
      // No active origin or no eligible visible provider means there is no
      // route request in flight. Clear stale road metrics and never leave an
      // endless "Calculating route..." label behind.
      setAllProviders((current) => current.map((provider) =>
        isValidMapCoord(provider.latitude, provider.longitude)
          ? {
              ...provider,
              distanceKm: undefined,
              routeDurationMin: null,
              routeSource: "unavailable",
              routeStatus: "unavailable",
            }
          : provider,
      ));
      return;
    }

    let active = true;
    const candidateIds = new Set(routeCandidateKey.split("|").filter(Boolean));
    const candidates = Array.from(candidateIds);

    setAllProviders((current) => current.map((provider) => {
      if (candidateIds.has(provider.id)) {
        return {
          ...provider,
          distanceKm: undefined,
          routeDurationMin: null,
          routeSource: undefined,
          routeStatus: "pending",
        };
      }

      if (isValidMapCoord(provider.latitude, provider.longitude)) {
        return {
          ...provider,
          distanceKm: undefined,
          routeDurationMin: null,
          routeSource: "unavailable",
          routeStatus: "unavailable",
        };
      }

      return provider;
    }));

    void getProviderRouteMetricsBatch(userLat, userLng, candidates).then((metrics) => {
      if (!active) return;
      const byId = new Map(metrics.map((metric) => [metric.id, metric]));

      setAllProviders((current) => current.map((provider) => {
        if (!candidateIds.has(provider.id)) return provider;
        const metric = byId.get(provider.id);
        if (!metric?.routed || metric.distanceKm == null) {
          return {
            ...provider,
            distanceKm: undefined,
            routeDurationMin: null,
            routeSource: metric?.source || "unavailable",
            routeStatus: "unavailable",
          };
        }
        return {
          ...provider,
          distanceKm: metric.distanceKm,
          routeDurationMin: metric.durationMin,
          routeSource: metric.source,
          routeStatus: "routed",
        };
      }));
    });

    return () => {
      active = false;
    };
  }, [routeCandidateKey, userLat, userLng]);

  useEffect(() => {
    if (!selectedProvider) return;
    const refreshed = allProviders.find((provider) => provider.id === selectedProvider.id);
    if (refreshed && refreshed !== selectedProvider) setSelectedProvider(refreshed);
  }, [allProviders, selectedProvider]);


  const sorted = useMemo(() => {
    const list = [...filtered];

    list.sort((a, b) => {
      if (sortBy === "recommended") return providerRecommendationScore(b) - providerRecommendationScore(a);
      if (sortBy === "rating") return (b.rating || 0) - (a.rating || 0);
      if (sortBy === "jobs") return (b.totalJobs || 0) - (a.totalJobs || 0);
      return (a.distanceKm ?? Number.POSITIVE_INFINITY) - (b.distanceKm ?? Number.POSITIVE_INFINITY);
    });

    return list;
  }, [filtered, sortBy]);

  const focusProvider = (provider: ExtendedProvider) => {
    // Selecting a worker moves only the map camera. It must never replace the
    // customer's service address with the provider's profile coordinates.
    setMapFocusTarget("provider");
    setSelectedProvider(provider);
  };

  const mapProviderMarkers = useMemo<AthooInteractiveMarker[]>(
    () => sorted
      .filter((provider) => isValidMapCoord(provider.latitude, provider.longitude))
      .slice(0, 30)
      .map((provider) => ({
        id: provider.id,
        label: provider.name,
        latitude: provider.latitude!,
        longitude: provider.longitude!,
        kind: "provider",
        color: provider.profileColor,
      })),
    [sorted],
  );

  const mapFocusCoordinate = useMemo<AthooMapCoordinate | null>(() => {
    if (mapFocusTarget === "provider" && selectedProvider && isValidMapCoord(selectedProvider.latitude, selectedProvider.longitude)) {
      return {
        latitude: selectedProvider.latitude!,
        longitude: selectedProvider.longitude!,
      };
    }
    if (pickedLocation) return pickedLocation;
    if (userLat !== undefined && userLng !== undefined) {
      return { latitude: userLat, longitude: userLng };
    }
    return liveGpsCoordinate;
  }, [
    liveGpsCoordinate,
    pickedLocation,
    mapFocusTarget,
    selectedProvider?.id,
    selectedProvider?.latitude,
    selectedProvider?.longitude,
    userLat,
    userLng,
  ]);

  const resolveAddressFromCoords = async (
    latitude: number, longitude: number, operation = addressOperation.begin(), includeLandmark = false,
  ): Promise<string | null> => {
    const fallback = `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
    setPickedAddress(fallback);
    setResolvingAddress(true);
    try {
      const details = await resolveLocationAddress(latitude, longitude, operation.signal, false, includeLandmark, partial => {
        if (operation.isCurrent()) setPickedAddress(partial.label);
      });
      if (!operation.isCurrent()) return null;
      setPickedAddress(details.label);
      return details.label;
    } catch {
      if (!operation.isCurrent()) return null;
      setPickedAddress(fallback);
      return fallback;
    } finally {
      if (operation.isCurrent()) setResolvingAddress(false);
    }
  };

  const navigateBackToBooking = (
    latitude: number,
    longitude: number,
    address: string
  ) => {
    router.replace({
      pathname: "/(customer)/book-service",
      params: {
        providerId: providerId || "",
        providerRate: providerRate ? String(providerRate) : undefined,
        pickedAddress: address,
        pickedLat: latitude.toString(),
        pickedLng: longitude.toString(),
      },
    } as any);
  };

  const handleCoordinateChange = async (latitude: number, longitude: number) => {
    gpsOperation.cancel();
    setLocationError("");
    const operation = addressOperation.begin();
    setLocating(false);
    setMapFocusTarget("location");
    setLocationAccuracyMeters(null);
    setPickedLocationSource("map");
    setPickedLocation({ latitude, longitude });
    setUserLat(latitude);
    setUserLng(longitude);
    const resolvedAddress = await resolveAddressFromCoords(latitude, longitude, operation);
    if (providerId && resolvedAddress && operation.isCurrent()) navigateBackToBooking(latitude, longitude, resolvedAddress);
  };

  const applyLocationSelection = (selection: LocationSelection) => {
    gpsOperation.cancel();
    addressOperation.cancel();
    setLocationError(selection.source === "current" && !hasUsableStreetDetail(selection.address) ? tr("GPS pin found. Add house, street or landmark details when booking.") : "");
    setLocating(false);
    setResolvingAddress(false);
    setMapFocusTarget("location");
    setLocationAccuracyMeters(selection.accuracy ?? null);
    if (selection.source === "current") {
      lastGpsFixAt.current = Date.now();
      setLiveGpsCoordinate({
        latitude: selection.latitude,
        longitude: selection.longitude,
      });
      if (!canSelectCurrentFix(selection.accuracy ?? null)) {
        setLocationError(tr("Approximate GPS location is shown. Adjust the map pin or search for your service address."));
        setShowMap(true);
        return;
      }
    }
    setPickedLocationSource(selection.source);
    setPickedLocation({ latitude: selection.latitude, longitude: selection.longitude });
    setPickedAddress(selection.address);
    setUserLat(selection.latitude);
    setUserLng(selection.longitude);
    setShowMap(true);
  };

  const openSelectedProvider = () => {
    if (!selectedProvider) return;
    router.push({
      pathname: "/(customer)/provider-detail",
      params: { providerId: selectedProvider.id, serviceId: selectedService || undefined },
    });
  };

  const bookSelectedProvider = () => {
    if (!selectedProvider) return;
    if (resolvingAddress) { showError(tr("Address updating"), tr("Please wait until the pin address is ready.")); return; }

    router.replace({
      pathname: "/(customer)/book-service",
      params: {
        providerId: selectedProvider.id,
        serviceId: selectedService || undefined,
        pickedAddress: pickedAddress || undefined,
        pickedLat: pickedLocation?.latitude?.toString(),
        pickedLng: pickedLocation?.longitude?.toString(),
      },
    } as any);
  };

  const usePickedAddressOnly = () => {
    if (!pickedLocation || !pickedAddress || resolvingAddress) return;

    router.replace({
      pathname: "/(customer)/book-service",
      params: {
        providerId: providerId || selectedProvider?.id || "",
        pickedAddress,
        pickedLat: pickedLocation.latitude.toString(),
        pickedLng: pickedLocation.longitude.toString(),
      },
    } as any);
  };

  return (
    <View style={[styles.container, { paddingTop: topPad, backgroundColor: theme.colors.background }]}>
      <LocationSearchPicker
        visible={locationPickerVisible}
        onClose={() => setLocationPickerVisible(false)}
        onSelect={applyLocationSelection}
        bias={pickedLocation || (userLat != null && userLng != null ? { latitude: userLat, longitude: userLng } : null)}
        savedLocations={savedLocations}
        title="Choose service location"
        onChooseOnMap={() => setShowMap(true)}
      />
      {locationError ? (
        <View style={{ marginHorizontal: 12, marginBottom: 8, borderWidth: 1, borderColor: theme.colors.danger, backgroundColor: theme.colors.dangerSoft, borderRadius: 12, padding: 10 }}>
          <Text style={{ color: theme.colors.danger, fontSize: 12, fontWeight: "700" }}>{locationError}</Text>
        </View>
      ) : null}
      <View style={[styles.header, { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border }]}>
        <View style={styles.searchRow}>
          <View style={[styles.searchBar, { backgroundColor: theme.colors.input, borderColor: theme.colors.border }]}>
            <Icon name="search" size={17} color={theme.colors.textMuted} />
            <TextInput
              style={[styles.searchInput, localizedText, { color: theme.colors.text }]}
              placeholder={t.searchPlaceholder}
              value={query}
              onChangeText={setQuery}
              placeholderTextColor={theme.colors.textMuted}
            />
            {query.length > 0 && (
              <Pressable accessibilityRole="button" accessibilityLabel={tr("Clear search")} style={styles.clearSearch} onPress={() => setQuery("")}>
                <Icon name="x" size={16} color={theme.colors.textMuted} />
              </Pressable>
            )}
          </View>

          <Pressable
            style={[styles.mapToggle, showMap && styles.mapToggleActive]}
            onPress={() => setShowMap(!showMap)}
            accessibilityRole="button"
            accessibilityLabel={showMap ? tr("Show provider list") : tr("Show provider map")}
            accessibilityState={{ selected: showMap }}
          >
            <Icon name="map" size={20} color={theme.colors.primary} />
          </Pressable>
        </View>

        <View style={styles.filterToolbar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={tr("Filters")}
            accessibilityState={{ expanded: draftFilters !== null }}
            onPress={() => {
              Keyboard.dismiss();
              setDraftFilters(filters);
            }}
            style={[styles.filtersTrigger, hasActiveFilters && styles.activeFilterTrigger]}
          >
            <Icon name="sliders" size={17} color={theme.colors.primary} />
            <Text style={[styles.filtersTriggerText, localizedText]}>{tr("Filters")}</Text>
          </Pressable>
          <Text style={[styles.filterToolbarCopy, localizedText]}>
            {selectedCity === "All Areas" ? t.allAreas : selectedCity}
          </Text>
        </View>

        {hasActiveFilters ? (
          <View style={styles.filterSummaryRow}>
            <View style={styles.filterSummaryLabel}>
              <Icon name="sliders" size={14} color={theme.colors.primary} />
              <Text style={[styles.filterSummaryText, localizedText]}>{tr("Filters applied")}</Text>
            </View>
            <Pressable
              onPress={() => setFilters(DEFAULT_SEARCH_FILTERS)}
              accessibilityRole="button"
              accessibilityLabel={tr("Reset filters")}
              style={({ pressed }) => [styles.resetFiltersButton, pressed && { opacity: 0.72 }]}
            >
              <Icon name="rotate-ccw" size={13} color={theme.colors.primary} />
              <Text style={styles.resetFiltersText}>{tr("Reset")}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {draftFilters && (
        <Modal transparent visible onRequestClose={() => setDraftFilters(null)} animationType="slide">
          <View style={styles.filterOverlay}>
            <Pressable style={StyleSheet.absoluteFill} onPress={() => setDraftFilters(null)} accessibilityRole="button" accessibilityLabel={tr("Close filters")} />
            <View accessibilityViewIsModal style={[styles.filterSheet, { paddingBottom: Math.max(insets.bottom, 12) }]}>
              <View style={styles.sheetHeader}>
                <Text accessibilityRole="header" style={[styles.sheetTitle, localizedText]}>{tr("Filters")}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel={tr("Close")} onPress={() => setDraftFilters(null)} style={styles.sheetClose}>
                  <Icon name="x" size={20} color={theme.colors.textSecondary} />
                </Pressable>
              </View>
              <ScrollView style={styles.filterScroll} contentContainerStyle={styles.filterOptions} keyboardShouldPersistTaps="handled">
                <Text accessibilityRole="header" style={[styles.filterHeading, localizedText]}>{tr("Area")}</Text>
                <View style={styles.cityRow}>
                  {cities.map((city) => {
                    const selected = draftFilters.city === city;
                    const label = city === "All Areas" ? t.allAreas : city;
                    return (
                      <Pressable
                        key={city}
                        onPress={() => setDraftFilters({ ...draftFilters, city })}
                        style={[styles.cityChip, selected && styles.cityChipActive]}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                      >
                        <Text style={[styles.cityText, selected && styles.cityTextActive]}>{label}</Text>
                      </Pressable>
                    );
                  })}
                </View>

                <Text accessibilityRole="header" style={[styles.filterHeading, localizedText]}>{t.sortBy}</Text>
                <View style={styles.sortRow}>
                  {[
                    { label: tr("Recommended"), value: "recommended" as const },
                    { label: tr("Nearest"), value: "nearby" as const },
                    { label: tr("Top Rated"), value: "rating" as const },
                    { label: tr("Most Jobs"), value: "jobs" as const },
                  ].map((item) => {
                    const selected = draftFilters.sort === item.value;
                    return (
                      <Pressable
                        key={item.value}
                        onPress={() => setDraftFilters({ ...draftFilters, sort: item.value })}
                        style={[styles.sortChip, selected && styles.sortChipActive]}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                      >
                        <Text style={[styles.sortText, selected && styles.sortTextActive]}>{item.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </ScrollView>
              <View style={styles.filterFooter}>
                <Pressable accessibilityRole="button" onPress={() => setDraftFilters(DEFAULT_SEARCH_FILTERS)} style={styles.clearFiltersButton}>
                  <Text style={styles.clearFiltersLabel}>{tr("Clear all")}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setFilters(draftFilters);
                    setDraftFilters(null);
                  }}
                  style={styles.resultsButton}
                >
                  <Text style={styles.resultsButtonLabel}>{tr("Apply filters")}</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>
      )}

      {showMap ? (
        <View style={styles.mapContainer}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={tr("Search for a service location")}
            onPress={() => setLocationPickerVisible(true)}
            style={[styles.mapLocationSearch, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
          >
            <Icon name="search" size={18} color={theme.colors.primary} />
            <View style={{ flex: 1 }}>
              <Text numberOfLines={2} style={[styles.mapLocationSearchText, localizedText, { color: pickedAddress ? theme.colors.text : theme.colors.textMuted }]}>
                {pickedAddress || tr("Search street, area, landmark or city")}
              </Text>
              <Text style={[styles.mapLocationSearchHint, localizedText, { color: theme.colors.textSecondary }]}>
                {locationAccuracyMeters != null
                  ? `${tr("GPS accuracy")} ±${Math.round(locationAccuracyMeters)} m`
                  : tr("GPS, saved places and map pin")}
              </Text>
            </View>
            <Icon name="chevron-right" size={17} color={theme.colors.textMuted} />
          </Pressable>
          {Platform.OS === "web" ? (
            <View
              style={[
                styles.mapBg,
                { alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.infoSoft },
              ]}
            >
              <Icon name="map-pin" size={40} color={theme.colors.primary} />
              <Text style={{ fontSize: 16, fontWeight: "700", color: theme.colors.text, marginTop: 12 }}>
                {tr("Map available in mobile app")}
              </Text>
              <Text
                style={{
                  fontSize: 13,
                  color: theme.colors.textSecondary,
                  marginTop: 6,
                  textAlign: "center",
                  paddingHorizontal: 24,
                }}
              >
                Open Athoo in the Android or iOS native app to use the interactive map
              </Text>
            </View>
          ) : (
            <View style={{ flex: 1 }}>
              <AthooInteractiveMap
                focusCoordinate={mapFocusCoordinate}
                selectedCoordinate={pickedLocation}
                userCoordinate={liveGpsCoordinate}
                selectedIsCurrentLocation={pickedLocationSource === "current"}
                providerMarkers={mapProviderMarkers}
                selectedProviderId={selectedProvider?.id || null}
                editable={pickAddress === "1" || Boolean(providerId)}
                onCoordinateChange={(latitude, longitude) => void handleCoordinateChange(latitude, longitude)}
                onProviderPress={(markerProviderId) => {
                  const provider = allProviders.find((candidate) => candidate.id === markerProviderId);
                  if (provider) focusProvider(provider);
                }}
              />

              {loadingProviders || (providerLoadError && !providersLoadedRef.current) ? (
                <View style={{ position: "absolute", top: 78, left: 12, right: 76, padding: 10, borderRadius: 12, backgroundColor: theme.colors.surface, flexDirection: "row", alignItems: "center", gap: 8 }}>
                  {loadingProviders ? <ActivityIndicator size="small" color={theme.colors.primary} /> : <Icon name="alert-circle" size={20} color={theme.colors.danger} />}
                  <Text style={{ flex: 1, color: theme.colors.textSecondary, fontSize: 12 }}>{loadingProviders ? tr("Loading nearby workers...") : providerLoadError}</Text>
                  {!loadingProviders && <Pressable accessibilityRole="button" testID="search-provider-load-retry-map" onPress={() => void loadProviders("refresh")}><Text style={{ color: theme.colors.primary, fontWeight: "800" }}>{tr("Retry")}</Text></Pressable>}
                </View>
              ) : null}
              <Pressable accessibilityRole="button" accessibilityLabel={tr("Find current location")} disabled={locating} style={styles.locateMeBtn} onPress={() => void handleLocateMe(true)}>
                {locating ? (
                  <ActivityIndicator size="small" color={theme.colors.primary} />
                ) : (
                  <Icon
                    name="navigation"
                    size={20}
                    color={liveGpsCoordinate ? theme.colors.primary : theme.colors.textSecondary}
                  />
                )}
              </Pressable>
            </View>
          )}

          {!pickedLocation && liveGpsCoordinate ? (
            <Pressable style={styles.pickedAddressBar} accessibilityRole="button" onPress={async () => {
              if (!await openExternalMap(liveGpsCoordinate)) showError("Could not open Google Maps. Try again.");
            }}>
              <Text style={{ color: theme.colors.primary, fontWeight: "700" }}>{tr("Open in Google Maps")}</Text>
            </Pressable>
          ) : null}
          {!!pickedLocation && (
            <View style={styles.pickedAddressBar}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.pickedAddressLabel, localizedText]}>{tr("Selected Address")}</Text>
                <Text style={styles.pickedAddressText} numberOfLines={4}>
                  {pickedAddress || tr("Getting address...")}
                </Text>
                {resolvingAddress ? <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>{tr("Refining address…")}</Text> : null}
                <Pressable accessibilityRole="button" onPress={async () => {
                  if (!await openExternalMap(pickedLocation)) showError("Could not open Google Maps. Try again.");
                }}>
                  <Text style={{ color: theme.colors.primary, fontSize: 12, fontWeight: "700", paddingVertical: 4 }}>{tr("Open in Google Maps")}</Text>
                </Pressable>
              </View>
              <Pressable
                style={styles.useAddressBtn}
                onPress={usePickedAddressOnly}
                disabled={resolvingAddress}
              >
                <Text style={styles.useAddressBtnText}>Use This</Text>
              </Pressable>
            </View>
          )}

          <View style={styles.mapBottomSheet}>
            <View style={styles.mapHandle} />
            {providersLoadedRef.current ? <Text style={styles.mapCount}>{sorted.length} workers in this area</Text> : <Text style={styles.mapCount}>{loadingProviders ? tr("Loading nearby workers...") : tr("Worker list unavailable")}</Text>}

            {selectedProvider ? (
              <View style={styles.selectedProviderBox}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.selectedProviderName}>{selectedProvider.name}</Text>
                  {isValidMapCoord(selectedProvider.latitude, selectedProvider.longitude) ? (
                    <Pressable accessibilityRole="button" onPress={async () => {
                      const opened = await openExternalDirections({ latitude: selectedProvider.latitude!, longitude: selectedProvider.longitude! });
                      if (!opened) showError("Could not open Google Maps. Try again.");
                    }}>
                      <Text style={[styles.selectedProviderMeta, { color: theme.colors.primary }]}>Google Maps Directions</Text>
                    </Pressable>
                  ) : null}
                </View>

                <View style={styles.selectedButtonsRow}>
                  <Pressable style={styles.profileBtn} onPress={openSelectedProvider}>
                    <Text style={styles.profileBtnText}>Profile</Text>
                  </Pressable>
                  <Pressable style={styles.bookBtn} onPress={bookSelectedProvider}>
                    <Text style={styles.bookBtnText}>Book Now</Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View style={styles.mapProviderRow}>
                  {(sorted.slice(0, 8) as any[]).map((p) => {
                    const serviceLabels = (p.services || []).map((service: string) => getCategoryBySlug(service)?.name || service).filter(Boolean);
                    const svcLabel = serviceLabels.length > 2
                      ? `${serviceLabels.slice(0, 2).join(" • ")} • +${serviceLabels.length - 2}`
                      : serviceLabels.join(" • ") || "Service";
                    const color = p.profileColor || theme.colors.primary;
                    const score = normalizeProviderRating(p.rating);
                    const rating = score > 0 ? score.toFixed(1) : t.newProvider;
                    const rateLabel = p.ratePerHour
                      ? `Rs. ${p.ratePerHour.toLocaleString()}/hr`
                      : "Negotiable";

                    return (
                      <Pressable
                        key={p.id}
                        style={[
                          styles.mapProviderCard,
                          (selectedProvider as any)?.id === p.id && styles.mapProviderCardActive,
                        ]}
                        onPress={() => focusProvider(p)}
                      >
                        {p.profileImage ? (
                          <PrivateImage objectPath={p.profileImage} style={styles.mapProviderAvatar} />
                        ) : (
                          <View
                            style={[
                              styles.mapProviderAvatar,
                              {
                                backgroundColor: color + "25",
                                borderColor: color + "50",
                              },
                            ]}
                          >
                            <Text style={[styles.mapProviderAvatarText, { color }]}>
                              {getInitials(p.name)}
                            </Text>
                          </View>
                        )}

                        <Text style={styles.mapProviderName}>{p.name.split(" ")[0]}</Text>
                        <Text style={styles.mapProviderService}>{svcLabel}</Text>

                        <View style={styles.mapProviderRating}>
                          <Icon name="star" size={10} color={theme.colors.accent} />
                          <Text style={styles.mapProviderRatingText}>{rating}</Text>
                        </View>

                        <Text style={styles.mapProviderPrice}>{rateLabel}</Text>

                      </Pressable>
                    );
                  })}
                </View>
              </ScrollView>
            )}

            <Pressable style={styles.viewListBtn} onPress={() => setShowMap(false)}>
              <Text style={styles.viewListText}>View Full List</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <FlatList
          style={styles.scroll}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 80 }]}
          showsVerticalScrollIndicator={false}
          data={loadingProviders || (providerLoadError && !providersLoadedRef.current) || sorted.length === 0 ? [] : sorted}
          keyExtractor={(p) => p.id}
          extraData={visibleImageIds}
          viewabilityConfig={viewabilityConfig}
          onViewableItemsChanged={onViewableItemsChanged}
          removeClippedSubviews
          initialNumToRender={6}
          maxToRenderPerBatch={6}
          windowSize={7}
          ListHeaderComponent={
            <>
              {query.trim().length > 0 && categoryMatches.length > 0 && (
                <View style={styles.matchHint} accessibilityRole="summary">
                  <Icon name="sparkles" size={15} color={theme.colors.primary} />
                  <Text style={styles.matchHintText}>Matching {categoryMatches.slice(0, 3).map((category) => category.name).join(", ")}</Text>
                </View>
              )}

              {!query && (
                <AnimatedCard delay={60}>
                  <View style={styles.servicesSection}>
                    <Text style={styles.sectionLabel}>Browse by Service</Text>
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={styles.servicesGrid}
                    >
                      {categories.map((s) => {
                        const appearance = getCategoryAppearance(s, theme);
                        const selected = selectedService === s.slug;
                        return (
                          <Pressable
                            key={s.id}
                            onPress={() => setFilters((current) => ({ ...current, service: selected ? null : s.slug }))}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            style={[
                              styles.serviceGridItem,
                              selected && {
                                backgroundColor: appearance.selectedBackground,
                                borderColor: appearance.accent,
                              },
                            ]}
                          >
                            <Icon
                              name={s.icon as any}
                              size={18}
                              color={selected ? appearance.accent : theme.colors.textSecondary}
                            />
                            <Text
                              style={[
                                styles.serviceGridText,
                                selected && { color: appearance.accent },
                              ]}
                            >
                              {isUrdu ? s.nameUrdu || s.name : s.name}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>
                  </View>
                </AnimatedCard>
              )}

              {providerLoadError && providersLoadedRef.current ? (
                <View style={{ marginBottom: 10, borderWidth: 1, borderColor: theme.colors.danger, backgroundColor: theme.colors.dangerSoft, borderRadius: 12, padding: 10, flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Icon name="alert-circle" size={16} color={theme.colors.danger} />
                  <Text style={{ color: theme.colors.danger, fontSize: 12, fontWeight: "700", flex: 1 }}>
                    Provider refresh failed. Showing the last loaded results.
                  </Text>
                  <Pressable onPress={() => void loadProviders("refresh")} accessibilityRole="button">
                    <Text style={{ color: theme.colors.primary, fontSize: 12, fontWeight: "800" }}>Retry</Text>
                  </Pressable>
                </View>
              ) : null}

              <View style={styles.resultsHeader}>
                <Text style={[styles.sectionLabel, styles.resultsTitle]}>
                  {selectedService
                    ? `${getCategoryBySlug(selectedService || "")?.name} Workers`
                    : query
                    ? `Results for "${query}"`
                    : "All Workers"}
                </Text>
                {providersLoadedRef.current && (
                  <Text style={styles.resultCount}>
                    {sorted.length} found •{" "}
                    {sortBy === "recommended"
                      ? "Recommended"
                      : sortBy === "nearby"
                      ? "Nearest first"
                      : sortBy === "rating"
                      ? "Top rated"
                      : "Most jobs"}
                  </Text>
                )}
              </View>
            </>
          }
          ListEmptyComponent={
            loadingProviders ? (
              <View style={styles.loadingListWrap}>
                <ActivityIndicator size="large" color={theme.colors.primary} />
                <Text style={styles.loadingListText} accessibilityLiveRegion="polite">{tr("Loading workers…")}</Text>
              </View>
            ) : providerLoadError && !providersLoadedRef.current ? (
              <AnimatedCard>
                <View style={styles.emptyState}>
                  <Icon name="alert-circle" size={36} color={theme.colors.danger} />
                  <Text style={[styles.emptyTitle, { color: theme.colors.danger }]}>Unable to load workers</Text>
                  <Text style={styles.emptySubtitle}>{providerLoadError}</Text>
                  <Pressable
                    onPress={() => void loadProviders("refresh")}
                    accessibilityRole="button"
                    testID="search-provider-load-retry-list"
                    style={{ marginTop: 10, paddingVertical: 10, paddingHorizontal: 18 }}
                  >
                    <Text style={{ color: theme.colors.primary, fontWeight: "800" }}>Retry</Text>
                  </Pressable>
                </View>
              </AnimatedCard>
            ) : (
              <AnimatedCard>
                <View style={styles.emptyState}>
                  <Icon name="search" size={36} color={theme.colors.textMuted} />
                  <Text style={styles.emptyTitle}>{tr("No workers found")}</Text>
                  <Text style={styles.emptySubtitle}>{tr("Try a different search or service")}</Text>
                </View>
              </AnimatedCard>
            )
          }
          renderItem={({ item: p }) => (
              <View key={p.id} style={styles.listCardWrap}>
                <ProviderCard
                  provider={p}
                  loadImage={visibleImageIds.has(p.id)}
                  onPress={() =>
                    router.push({
                      pathname: "/(customer)/provider-detail",
                      params: { providerId: p.id, serviceId: selectedService || undefined },
                    })
                  }
                />
              </View>
          )}
        />
      )}
    </View>
  );
}

const createStyles = (theme: AthooTheme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },

  header: {
    backgroundColor: theme.colors.surface,
    paddingHorizontal: redesign.layout.horizontalPadding,
    paddingBottom: 14,
    borderBottomWidth: redesign.visual.cardBorderWidth,
    borderBottomColor: theme.colors.border,
    zIndex: 10,
    paddingTop: 12,
    gap: 10,
  },

  searchRow: { flexDirection: "row", gap: 8 },

  searchBar: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.colors.input,
    borderRadius: theme.radius.md,
    paddingHorizontal: 12,
    minHeight: redesign.control.standardHeight,
    gap: 8,
    borderWidth: redesign.visual.inputBorderWidth,
    borderColor: theme.colors.border,
  },

  clearSearch: { width: redesign.control.iconButtonSize, minHeight: redesign.control.compactHeight, alignItems: "center", justifyContent: "center", marginEnd: -6 },
  searchInput: { flex: 1, minWidth: 0, ...theme.typography.body, color: theme.colors.text, paddingVertical: 0 },

  mapToggle: {
    width: redesign.control.standardHeight,
    minHeight: redesign.control.standardHeight,
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: theme.colors.primary,
  },

  mapToggleActive: { backgroundColor: theme.colors.infoSoft },

  filterToolbar: { flexDirection: "row", alignItems: "center", gap: 12 },
  filtersTrigger: {
    flexDirection: "row", alignItems: "center", gap: 8, minHeight: redesign.control.compactHeight,
    paddingHorizontal: 12, borderRadius: theme.radius.sm, borderColor: theme.colors.border,
    borderWidth: StyleSheet.hairlineWidth, backgroundColor: theme.colors.surfaceAlt,
  },
  activeFilterTrigger: { borderColor: theme.colors.primary, backgroundColor: theme.colors.infoSoft },
  filtersTriggerText: { ...theme.typography.label, color: theme.colors.primary },
  filterToolbarCopy: { ...theme.typography.body, color: theme.colors.textSecondary, flex: 1, minWidth: 0 },
  filterOverlay: { flex: 1, justifyContent: "flex-end", alignItems: "center", backgroundColor: theme.colors.overlay },
  filterSheet: {
    width: "100%", maxWidth: 560, maxHeight: "88%", backgroundColor: theme.colors.surface,
    borderTopLeftRadius: theme.radius.lg, borderTopRightRadius: theme.radius.lg, paddingHorizontal: 16, paddingTop: 8, gap: 12,
  },
  sheetHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  sheetTitle: { ...theme.typography.h2, color: theme.colors.text, flex: 1 },
  sheetClose: { width: redesign.control.iconButtonSize, height: redesign.control.iconButtonSize, alignItems: "center", justifyContent: "center" },
  filterScroll: { flexGrow: 0, flexShrink: 1 },
  filterOptions: { gap: 10, paddingBottom: 12 },
  filterHeading: { ...theme.typography.bodyStrong, color: theme.colors.text, marginTop: 4 },
  filterFooter: { flexDirection: "row", gap: 10 },
  clearFiltersButton: { flex: 1, minWidth: 0, minHeight: redesign.control.standardHeight, padding: 10, justifyContent: "center", alignItems: "center", borderWidth: 1, borderColor: theme.colors.border, borderRadius: theme.radius.sm },
  clearFiltersLabel: { ...theme.typography.label, color: theme.colors.primary, textAlign: "center" },
  resultsButton: { flex: 1, minWidth: 0, minHeight: redesign.control.standardHeight, padding: 10, justifyContent: "center", alignItems: "center", backgroundColor: theme.colors.primary, borderRadius: theme.radius.sm },
  resultsButtonLabel: { ...theme.typography.label, color: theme.dark ? theme.colors.onLight : theme.colors.onBrand, textAlign: "center" },
  cityRow: { flexWrap: "wrap", flexDirection: "row", gap: 6, alignItems: "center" },

  cityChip: {
    minHeight: 48,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: theme.radius.pill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.background,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },

  cityChipActive: {
    backgroundColor: theme.colors.infoSoft,
    borderColor: theme.colors.primary,
  },

  cityText: { fontSize: 12, fontWeight: "600", color: theme.colors.textSecondary },
  cityTextActive: { color: theme.colors.primary },

  sortRow: { flexWrap: "wrap", flexDirection: "row", gap: 6, paddingTop: 1, alignItems: "center" },

  sortChip: {
    minHeight: 48,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: theme.radius.pill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surfaceAlt,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },

  sortChipActive: {
    backgroundColor: theme.colors.infoSoft,
    borderColor: theme.colors.primary,
  },

  sortText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.colors.textSecondary,
  },

  sortTextActive: {
    color: theme.colors.primary,
  },

  filterSummaryRow: {
    minHeight: 32,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingTop: 2,
  },
  filterSummaryLabel: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
  },
  filterSummaryText: {
    ...theme.typography.caption,
    color: theme.colors.textSecondary,
    flexShrink: 1,
  },
  resetFiltersButton: {
    minHeight: redesign.control.compactHeight,
    maxWidth: "50%",
    paddingVertical: 6,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingHorizontal: 10,
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surfaceAlt,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  resetFiltersText: {
    ...theme.typography.label,
    flexShrink: 1,
    textAlign: "center",
    color: theme.colors.primary,
  },

  mapContainer: { flex: 1 },
  mapLocationSearch: { position: "absolute", top: 10, left: redesign.layout.horizontalPadding, right: redesign.layout.horizontalPadding, zIndex: 20, minHeight: redesign.control.standardHeight, borderRadius: theme.radius.md, borderWidth: redesign.visual.inputBorderWidth, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, backgroundColor: theme.colors.surface, borderColor: theme.colors.border, ...theme.shadows.sm },
  mapLocationSearchText: { fontSize: 14, fontWeight: "800" },
  mapLocationSearchHint: { marginTop: 2, fontSize: 10 },
  mapBg: { flex: 1 },

  locateMeBtn: {
    position: "absolute",
    top: 78,
    right: redesign.layout.horizontalPadding,
    width: redesign.control.iconButtonSize,
    height: redesign.control.iconButtonSize,
    borderRadius: theme.radius.pill,
    backgroundColor: theme.colors.surface,
    alignItems: "center",
    justifyContent: "center",
    ...theme.shadows.sm,
  },

  pickedAddressBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: theme.colors.surface,
    paddingHorizontal: redesign.layout.horizontalPadding,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },

  pickedAddressLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.colors.primary,
    marginBottom: 2,
  },

  pickedAddressText: {
    fontSize: 12,
    color: theme.colors.text,
    lineHeight: 17,
  },

  useAddressBtn: {
    backgroundColor: theme.colors.secondary,
    borderRadius: theme.radius.md,
    minHeight: redesign.control.compactHeight,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },

  useAddressBtnText: {
    color: theme.colors.onBrand,
    fontWeight: "700",
    fontSize: 12,
  },

  mapBottomSheet: {
    backgroundColor: theme.colors.surface,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 16,
    paddingBottom: 8,
    gap: 12,
    shadowColor: theme.colors.text,
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.08,
    shadowRadius: 16,
    elevation: 6,
  },

  mapHandle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: theme.colors.border,
    alignSelf: "center",
  },

  mapCount: { fontSize: 14, fontWeight: "700", color: theme.colors.text },

  selectedProviderBox: {
    backgroundColor: theme.colors.background,
    borderRadius: 16,
    padding: 14,
    gap: 12,
  },

  selectedProviderName: {
    fontSize: 15,
    fontWeight: "800",
    color: theme.colors.text,
  },

  selectedProviderMeta: {
    fontSize: 12,
    color: theme.colors.textSecondary,
    marginTop: 3,
  },

  selectedButtonsRow: {
    flexDirection: "row",
    gap: 10,
  },

  profileBtn: {
    flex: 1,
    backgroundColor: theme.colors.surfaceAlt,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: "center",
    borderWidth: 1,
    borderColor: theme.colors.border,
  },

  profileBtnText: {
    color: theme.colors.text,
    fontWeight: "700",
    fontSize: 13,
  },

  bookBtn: {
    flex: 1,
    backgroundColor: theme.colors.primary,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: "center",
  },

  bookBtnText: {
    color: theme.colors.onBrand,
    fontWeight: "700",
    fontSize: 13,
  },

  mapProviderRow: { flexDirection: "row", gap: 8 },

  mapProviderCard: {
    width: 102,
    backgroundColor: theme.colors.background,
    borderRadius: 14,
    padding: 10,
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },

  mapProviderCardActive: {
    borderColor: theme.colors.primary,
    borderWidth: 2,
  },

  mapProviderAvatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: theme.colors.primary,
  },

  mapProviderAvatarText: {
    fontSize: 13,
    fontWeight: "800",
    color: theme.colors.primary,
  },

  mapProviderName: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.colors.text,
  },

  mapProviderService: {
    fontSize: 10,
    color: theme.colors.textSecondary,
  },

  mapProviderRating: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },

  mapProviderRatingText: {
    fontSize: 10,
    fontWeight: "600",
    color: theme.colors.text,
  },

  mapProviderPrice: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.colors.primary,
    textAlign: "center",
  },

  mapProviderDistance: {
    fontSize: 10,
    color: theme.colors.textMuted,
  },

  viewListBtn: {
    backgroundColor: theme.colors.primary,
    borderRadius: 14,
    paddingVertical: 12,
    alignItems: "center",
  },

  viewListText: {
    color: theme.colors.onBrand,
    fontWeight: "700",
    fontSize: 14,
  },

  scroll: { flex: 1 },
  matchHint: { flexDirection: "row", alignItems: "center", gap: 7, marginHorizontal: 16, marginTop: 10, padding: 10, borderRadius: 12, backgroundColor: theme.colors.surfaceAlt, borderWidth: 1, borderColor: theme.colors.primary + "33" },
  matchHintText: { flex: 1, color: theme.colors.primaryPressed, fontSize: 13, fontWeight: "700" },

  scrollContent: { padding: 16, paddingBottom: 100 },

  servicesSection: { marginBottom: 14 },
  sectionLabel: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.colors.text,
    marginBottom: 10,
  },

  servicesGrid: { flexDirection: "row", gap: 8, paddingRight: 12 },

  serviceGridItem: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: theme.radius.pill,
    backgroundColor: theme.colors.surface,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },

  serviceGridText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.colors.textSecondary,
  },

  resultsHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 10,
    marginBottom: 12,
  },
  resultsTitle: {
    flex: 1,
    marginBottom: 0,
  },

  resultCount: {
    maxWidth: "46%",
    fontSize: 12,
    lineHeight: 17,
    color: theme.colors.textSecondary,
    textAlign: "right",
  },

  loadingListWrap: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 36,
  },

  loadingListText: {
    marginTop: 10,
    color: theme.colors.textSecondary,
  },

  emptyState: {
    alignItems: "center",
    gap: 8,
    paddingVertical: 42,
  },

  emptyTitle: {
    fontSize: 17,
    fontWeight: "700",
    color: theme.colors.text,
  },

  emptySubtitle: {
    fontSize: 13,
    color: theme.colors.textSecondary,
  },

  listCardWrap: {
    position: "relative",
  },

  distanceBadge: {
    position: "absolute",
    left: 12,
    top: 12,
    zIndex: 5,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: theme.colors.surface,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 16,
    shadowColor: theme.colors.text,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.08,
    shadowRadius: 8,
    elevation: 3,
  },

  distanceBadgeText: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.colors.primary,
  },
});
