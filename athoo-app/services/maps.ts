import { readRoadDirections, UNAVAILABLE_ROAD_ROUTE, type DirectionsResult } from "@/services/roadDirections";
/**
 * Open mapping and geocoding helpers for Athoo.
 *
 * Mobile clients never carry map-provider credentials. Address search,
 * reverse geocoding, tiles, and directions are proxied through the Athoo API.
 * The backend can switch between Mapbox and open/custom providers through
 * deployment configuration without changing mobile screens.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as ExpoLocation from "expo-location";
import { getDistanceKm } from "@/utils/distance";
import { chooseDetailedAddress, describeNearbyLandmark, isCoordinateAddress, type ResolvedAddress, type NearbyLandmark, type ServerAddressDetails } from "./addressDetails";
import { api } from "./api";
import { parseCoordinateSearch, exactCoordinateSuggestion } from "./coordinateSearch";
import { validCoordinatePair } from "./addressDetails";
import { withinAddressDeadline } from "./addressDeadline";

export type AddressPrecision = "building" | "street" | "area" | "city" | "region" | "coordinate";

export interface PlaceSuggestion {
  placeId: string;
  label: string;
  primary: string;
  secondary: string;
  lat: number;
  lng: number;
  city?: string;
  area?: string;
  province?: string;
  countryCode?: string;
  postcode?: string;
  precision: AddressPrecision;
  source: string;
  distanceKm?: number;
}

export interface PlaceCoords {
  lat: number;
  lng: number;
  formattedAddress: string;
}

const REVERSE_CACHE_KEY = "athoo:reverse-geocode-cache:v4";
const REVERSE_CACHE_MAX = 40;
const REVERSE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REVERSE_FRESH_MS = 60 * 1000;

type ReverseResult = { address: string | null; details?: ServerAddressDetails; nearbyLandmark?: NearbyLandmark };
type ReverseCacheEntry = ReverseResult & { key: string; storedAt: number };
const reverseMemory = new Map<string, ReverseCacheEntry>();
let hydration: Promise<void> | undefined;
let persistTail = Promise.resolve();

function reverseCacheId(lat: number, lng: number, includeLandmark: boolean): string {
  // About one metre of rounding, not a coarse neighbourhood cache.
  return `${lat.toFixed(5)},${lng.toFixed(5)}:${includeLandmark ? "landmark" : "address"}`;
}
function getReverseCache(id: string): ReverseCacheEntry | undefined {
  const entry = reverseMemory.get(id);
  const ttl = id.endsWith(":landmark") ? 5 * 60_000 : REVERSE_CACHE_TTL_MS;
  if (!entry || Date.now() - entry.storedAt > ttl || entry.storedAt > Date.now()) return;
  return entry;
}
function hydrateReverseCache() {
  if (!hydration) hydration = (async () => {
    try {
      const raw = await AsyncStorage.getItem(REVERSE_CACHE_KEY);
      const rows = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(rows)) return;
      for (const entry of rows.slice(0, REVERSE_CACHE_MAX)) {
        if (entry && typeof entry.key === "string" && typeof entry.address === "string" && typeof entry.storedAt === "number" && !reverseMemory.has(entry.key)) {
          reverseMemory.set(entry.key, entry);
        }
      }
      while (reverseMemory.size > REVERSE_CACHE_MAX) reverseMemory.delete(reverseMemory.keys().next().value!);
    } catch { /* Storage is only an optimization. */ }
  })();
  return hydration;
}
function writeReverseCache(id: string, result: ReverseResult) {
  reverseMemory.delete(id);
  reverseMemory.set(id, { ...result, key: id, storedAt: Date.now() });
  while (reverseMemory.size > REVERSE_CACHE_MAX) reverseMemory.delete(reverseMemory.keys().next().value!);
  // Serialize writes so two parallel lookups cannot lose each other's entry.
  persistTail = persistTail.then(async () => {
    const entries = [...reverseMemory.values()].filter(entry => getReverseCache(entry.key)).slice(-REVERSE_CACHE_MAX);
    await AsyncStorage.setItem(REVERSE_CACHE_KEY, JSON.stringify(entries));
  }).catch(() => {});
}

export async function searchAddress(
  query: string,
  bias?: { latitude: number; longitude: number } | null,
  limit = 10,
  signal?: AbortSignal,
  timeoutMs = 9_000,
): Promise<PlaceSuggestion[]> {
  const trimmed = query.replace(/\s+/g, " ").trim();
  if (trimmed.length < 3 || trimmed.length > 160 || signal?.aborted) return [];
  const coordinate = parseCoordinateSearch(trimmed);
  if (coordinate.kind === "invalid") return [];
  if (coordinate.kind === "coordinate") {
    const { latitude, longitude } = coordinate;
    // Reverse lookup supplies descriptive metadata only; it may never move
    // or replace the exact coordinates explicitly entered by the user.
    const details = await withinAddressDeadline(Math.min(timeoutMs, 7500), signal, lookupSignal =>
      resolveLocationAddress(latitude, longitude, lookupSignal, true, true));
    if (signal?.aborted) return [];
    return [exactCoordinateSuggestion(coordinate, details)];
  }
  const data = await api.request<{ results?: PlaceSuggestion[] }>(
    "/api/geo/search",
    {
      method: "GET",
      auth: true,
      params: {
        q: trimmed,
        limit,
        ...(bias && Number.isFinite(bias.latitude) && Number.isFinite(bias.longitude)
          ? { lat: bias.latitude, lng: bias.longitude }
          : {}),
      },
      timeoutMs,
      signal,
    },
  );
  return Array.isArray(data.results)
    ? data.results
        .filter((result) =>
          typeof result?.label === "string" &&
          typeof result?.primary === "string" &&
          validCoordinatePair(result?.lat, result?.lng),
        )
        .map((result) => ({ ...result, lat: Number(result.lat), lng: Number(result.lng) }))
    : [];
}

async function reverseServerAddress(lat: number, lng: number, signal?: AbortSignal, includeLandmark = false): Promise<ReverseResult> {
  const cacheId = reverseCacheId(lat, lng, includeLandmark);
  const recent = getReverseCache(cacheId);
  if (recent && Date.now() - recent.storedAt <= REVERSE_FRESH_MS) return recent;
  // Read disk concurrently with the real network request; slow storage does not
  // block a new GPS fix or a valid provider result.
  void hydrateReverseCache();
  try {
    const data = await withinAddressDeadline(5_500, signal, lookupSignal => api.request<{ address?: string; details?: ServerAddressDetails; cacheable?: boolean; nearbyLandmark?: NearbyLandmark }>("/api/geo/reverse", {
      method: "GET",
      auth: true,
      params: { lat, lng, ...(includeLandmark ? { landmark: "1" } : {}) },
      timeoutMs: 5_500,
      signal: lookupSignal,
    }));
    const address = typeof data?.address === "string" ? data.address.trim() : "";
    if (data && address && !isCoordinateAddress(address)) {
      const result = { address, details: data.details, nearbyLandmark: data.nearbyLandmark };
      if (data.cacheable === true && !signal?.aborted) writeReverseCache(cacheId, result);
      return result;
    }
  } catch { /* Keep a nearby cached address only for the exact rounded pin. */ }
  return getReverseCache(cacheId) || { address: null };
}

/** Both sources run together. A usable label can be displayed immediately,
 * without waiting for an optional street/landmark refinement. */
let pendingNativeGeocodes = 0;
export async function resolveLocationAddress(lat: number, lng: number, signal?: AbortSignal, includeMetadata = true, includeLandmark = false, onProgress?: (address: ResolvedAddress) => void): Promise<ResolvedAddress> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new RangeError("Invalid location coordinates");
  const recent = getReverseCache(reverseCacheId(lat, lng, includeLandmark));
  if (!signal?.aborted && recent && Date.now() - recent.storedAt <= REVERSE_FRESH_MS) {
    const cachedDetails = describeNearbyLandmark(chooseDetailedAddress(recent.address, null, lat, lng, recent.details), recent.nearbyLandmark);
    if (cachedDetails.hasStreetDetail && (!includeMetadata || (cachedDetails.city && cachedDetails.area && cachedDetails.countryCode))) {
      onProgress?.(cachedDetails);
      return cachedDetails;
    }
  }
  let server: ReverseResult = { address: null };
  let native: ExpoLocation.LocationGeocodedAddress | undefined;
  const combined = () => describeNearbyLandmark(chooseDetailedAddress(server.address, native, lat, lng, server.details), server.nearbyLandmark);
  const publish = () => { if (!signal?.aborted) onProgress?.(combined()); };
  const device = new Promise<ExpoLocation.LocationGeocodedAddress | undefined>((resolve) => {
    if (signal?.aborted) { resolve(undefined); return; }
    let completed = false;
    const finish = (value?: ExpoLocation.LocationGeocodedAddress) => {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      clearTimeout(startTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish();
    const timer = setTimeout(onAbort, 2_800);
    const startTimer = setTimeout(() => {
      if (signal?.aborted || pendingNativeGeocodes >= 2) { finish(); return; }
      pendingNativeGeocodes += 1;
      void Promise.resolve().then(() => ExpoLocation.reverseGeocodeAsync({ latitude: lat, longitude: lng }))
        .then(results => finish(results[0]), onAbort)
        .finally(() => { pendingNativeGeocodes -= 1; });
    }, 80);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  await Promise.all([
    reverseServerAddress(lat, lng, signal, includeLandmark).then(value => { server = value; publish(); }),
    device.then(value => { native = value; publish(); }),
  ]);
  const result = combined();
  // New providers return actual reverse metadata; only older/partial sources
  // need a short regional forward-search fallback. Never move the pin.
  if (includeMetadata && !signal?.aborted && (!result.city || !result.area || !result.countryCode) && !isCoordinateAddress(result.label)) {
    try {
      const baseLabel = chooseDetailedAddress(server.address, native, lat, lng, server.details).label;
      if (parseCoordinateSearch(baseLabel).kind !== "text") return result;
      const matches = await withinAddressDeadline(1_800, signal, lookupSignal => searchAddress(baseLabel.slice(0, 160), { latitude: lat, longitude: lng }, 5, lookupSignal, 1_800)) || [];
      const nearest = matches
        .filter(item => item.city?.trim() && item.area?.trim() && item.countryCode?.trim())
        .map(item => ({ item, distance: getDistanceKm(lat, lng, item.lat, item.lng) }))
        .filter(match => Number.isFinite(match.distance) && match.distance <= 0.25)
        .sort((a, b) => a.distance - b.distance)[0]?.item;
      if (nearest) return { ...result, city: result.city || nearest.city, area: result.area || nearest.area, province: result.province || nearest.province, countryCode: result.countryCode || nearest.countryCode, postcode: result.postcode || nearest.postcode };
    } catch { /* Preserve a valid pin and honest partial address. */ }
  }
  return result;
}

export async function reverseGeocode(lat: number, lng: number, signal?: AbortSignal, includeLandmark = false): Promise<string | null> {
  const result = await resolveLocationAddress(lat, lng, signal, false, includeLandmark);
  return isCoordinateAddress(result.label) ? null : result.label;
}


export interface RouteMetricDestination {
  id: string;
  lat: number;
  lng: number;
}

export interface RouteMetric {
  id: string;
  distanceKm: number | null;
  durationMin: number | null;
  source: string;
  routed: boolean;
}

export async function getRouteMetricsBatch(
  originLat: number,
  originLng: number,
  destinations: RouteMetricDestination[],
): Promise<RouteMetric[]> {
  const normalized = destinations
    .filter((destination) =>
      Boolean(destination.id) &&
      Number.isFinite(destination.lat) &&
      Number.isFinite(destination.lng) &&
      Math.abs(destination.lat) <= 90 &&
      Math.abs(destination.lng) <= 180,
    )
    .slice(0, 12);

  if (
    !Number.isFinite(originLat) ||
    !Number.isFinite(originLng) ||
    Math.abs(originLat) > 90 ||
    Math.abs(originLng) > 180 ||
    !normalized.length
  ) {
    return [];
  }

  try {
    const data = await api.request<{ routes?: Partial<RouteMetric>[] }>("/api/geo/route-metrics", {
      method: "POST",
      auth: true,
      body: { originLat, originLng, destinations: normalized },
      timeoutMs: 15_000,
    });

    return Array.isArray(data.routes)
      ? data.routes
          .filter((route) => typeof route?.id === "string")
          .map((route) => ({
            id: String(route.id),
            distanceKm:
              route.distanceKm == null || !Number.isFinite(Number(route.distanceKm))
                ? null
                : Number(route.distanceKm),
            durationMin:
              route.durationMin == null || !Number.isFinite(Number(route.durationMin))
                ? null
                : Number(route.durationMin),
            source:
              typeof route.source === "string" && route.source.trim()
                ? route.source.replace(/-cache$/, "")
                : "unavailable",
            routed: route.routed === true,
          }))
      : [];
  } catch {
    return [];
  }
}

export async function getProviderRouteMetricsBatch(
  originLat: number,
  originLng: number,
  providerIds: string[],
): Promise<RouteMetric[]> {
  const normalizedProviderIds = Array.from(
    new Set(
      providerIds
        .map((providerId) => String(providerId || "").trim())
        .filter(Boolean),
    ),
  ).slice(0, 12);

  if (
    !Number.isFinite(originLat) ||
    !Number.isFinite(originLng) ||
    Math.abs(originLat) > 90 ||
    Math.abs(originLng) > 180 ||
    !normalizedProviderIds.length
  ) {
    return [];
  }

  try {
    const data = await api.request<{ routes?: Partial<RouteMetric>[] }>(
      "/api/geo/provider-route-metrics",
      {
        method: "POST",
        auth: true,
        body: {
          originLat,
          originLng,
          providerIds: normalizedProviderIds,
        },
        timeoutMs: 15_000,
      },
    );

    return Array.isArray(data.routes)
      ? data.routes
          .filter((route) => typeof route?.id === "string")
          .map((route) => ({
            id: String(route.id),
            distanceKm:
              route.distanceKm == null || !Number.isFinite(Number(route.distanceKm))
                ? null
                : Number(route.distanceKm),
            durationMin:
              route.durationMin == null || !Number.isFinite(Number(route.durationMin))
                ? null
                : Number(route.durationMin),
            source:
              typeof route.source === "string" && route.source.trim()
                ? route.source.replace(/-cache$/, "")
                : "unavailable",
            routed: route.routed === true,
          }))
      : [];
  } catch {
    return [];
  }
}
export type { DirectionsResult } from "@/services/roadDirections";

export async function getDirections(
  originLat: number,
  originLng: number,
  destLat: number,
  destLng: number,
): Promise<DirectionsResult> {
  try {
    const data = await api.request<Partial<DirectionsResult>>("/api/geo/directions", {
      method: "GET",
      auth: true,
      params: { originLat, originLng, destLat, destLng },
      timeoutMs: 10_000,
    });
    return readRoadDirections(data);
  } catch {
    return UNAVAILABLE_ROAD_ROUTE;
  }
}
