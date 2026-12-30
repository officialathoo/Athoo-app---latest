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
import { chooseDetailedAddress, describeNearbyLandmark, isCoordinateAddress, type ResolvedAddress, type NearbyLandmark } from "./addressDetails";
import { api } from "./api";

export type AddressPrecision = "building" | "street" | "area" | "city" | "region";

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

const REVERSE_CACHE_KEY = "athoo:reverse-geocode-cache:v3";
const REVERSE_CACHE_MAX = 40;
const REVERSE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type ReverseCacheEntry = { key: string; address: string; storedAt: number };

function reverseCacheId(lat: number, lng: number): string {
  return `${lat.toFixed(6)},${lng.toFixed(6)}`;
}

async function readReverseCache(id: string): Promise<string | null> {
  try {
    const raw = await AsyncStorage.getItem(REVERSE_CACHE_KEY);
    if (!raw) return null;
    const entries = JSON.parse(raw) as ReverseCacheEntry[];
    const found = entries.find((entry) => entry.key === id && Date.now() - entry.storedAt <= REVERSE_CACHE_TTL_MS);
    return found?.address || null;
  } catch {
    return null;
  }
}

async function writeReverseCache(id: string, address: string): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(REVERSE_CACHE_KEY);
    const existing = raw ? (JSON.parse(raw) as ReverseCacheEntry[]) : [];
    const next = [
      { key: id, address, storedAt: Date.now() },
      ...existing.filter((entry) => entry.key !== id && Date.now() - entry.storedAt <= REVERSE_CACHE_TTL_MS),
    ].slice(0, REVERSE_CACHE_MAX);
    await AsyncStorage.setItem(REVERSE_CACHE_KEY, JSON.stringify(next));
  } catch {
    // Cache failure must never prevent address selection.
  }
}

export async function searchAddress(
  query: string,
  bias?: { latitude: number; longitude: number } | null,
  limit = 10,
  signal?: AbortSignal,
  timeoutMs = 9_000,
): Promise<PlaceSuggestion[]> {
  const trimmed = query.replace(/\s+/g, " ").trim();
  if (trimmed.length < 3) return [];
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
          Number.isFinite(Number(result?.lat)) &&
          Number.isFinite(Number(result?.lng)),
        )
        .map((result) => ({ ...result, lat: Number(result.lat), lng: Number(result.lng) }))
    : [];
}

async function reverseServerAddress(lat: number, lng: number, signal?: AbortSignal, includeLandmark = false): Promise<{ address: string | null; nearbyLandmark?: NearbyLandmark }> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { address: null };
  const cacheId = reverseCacheId(lat, lng);
  const cached = await readReverseCache(cacheId);

  try {
    const data = await api.request<{ address?: string; cacheable?: boolean; nearbyLandmark?: NearbyLandmark }>("/api/geo/reverse", {
      method: "GET",
      auth: true,
      params: { lat, lng, ...(includeLandmark ? { landmark: "1" } : {}) },
      timeoutMs: 8_000,
      signal,
    });
    const address = typeof data.address === "string" ? data.address.trim() : "";
    if (address && !isCoordinateAddress(address)) {
      // Mapbox temporary geocoding results must not be persisted. The backend
      // explicitly marks whether the selected provider permits local caching.
      if (data.cacheable !== false) void writeReverseCache(cacheId, address);
      return { address, nearbyLandmark: data.nearbyLandmark };
    }
  } catch {
    // Cached address is preferable to blocking a slow/offline user flow.
  }

  return { address: cached };
}

/** Resolve the most detailed genuine address from existing free sources.
 * Native geocoding has no new API key or billing requirement. Bound its wait,
 * and let the existing authenticated API or cached address handle failures.
 */
let pendingNativeGeocodes = 0;
export async function resolveLocationAddress(lat: number, lng: number, signal?: AbortSignal, includeMetadata = true, includeLandmark = false): Promise<ResolvedAddress> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new RangeError("Invalid location coordinates");
  }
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
    const timer = setTimeout(onAbort, 5_000);
    // Rapidly moving a pin must not issue a native request for every old
    // position. Only two native lookups can be outstanding, since the device
    // SDK cannot cancel a lookup once it begins.
    const startTimer = setTimeout(() => {
      if (signal?.aborted || pendingNativeGeocodes >= 2) { finish(); return; }
      pendingNativeGeocodes += 1;
      void Promise.resolve().then(() => ExpoLocation.reverseGeocodeAsync({ latitude: lat, longitude: lng }))
        .then(results => finish(results[0]), onAbort)
        .finally(() => { pendingNativeGeocodes -= 1; });
    }, 150);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  const [server, address] = await Promise.all([reverseServerAddress(lat, lng, signal, includeLandmark), device]);
  const result = chooseDetailedAddress(server.address, address, lat, lng);
  // A nearby search match can supply city/area metadata when the device
  // lacks those fields. Never move the GPS pin or invent a building address.
  if (includeMetadata && !signal?.aborted && (!result.city || !result.area || !result.countryCode) && !isCoordinateAddress(result.label)) {
    try {
      const matches = await searchAddress(result.label.slice(0, 160), { latitude: lat, longitude: lng }, 5, signal, 4_000);
      const nearest = matches
        .filter(item => item.city?.trim() && item.area?.trim() && item.countryCode?.trim())
        .map(item => ({ item, distance: getDistanceKm(lat, lng, item.lat, item.lng) }))
        .filter(match => Number.isFinite(match.distance) && match.distance <= 0.25)
        .sort((a, b) => a.distance - b.distance)[0]?.item;
      if (nearest) return describeNearbyLandmark({ ...result, city: result.city || nearest.city, area: result.area || nearest.area, province: result.province || nearest.province, countryCode: result.countryCode || nearest.countryCode, postcode: result.postcode || nearest.postcode }, server.nearbyLandmark);
    } catch {
      // Keep the original address and let the existing form validate metadata.
    }
  }
  return describeNearbyLandmark(result, server.nearbyLandmark);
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
