import { discardUpstreamBody, MAP_JSON_MAX_BYTES, readBoundedUpstreamJson } from "../../lib/outboundHttp.ts";
import type { DirectionsResult, GeoLandmark, GeoResult, GeoReverseAddress, MapOperationProvider, ReverseRequest, SearchRequest } from "../types.ts";
import { baseUrl, envBool, fetchWithTimeout, haversineKm, precisionFromText, validCoordinate } from "../utils.ts";

interface TomTomAddress {
  freeformAddress?: string;
  streetNumber?: string;
  streetName?: string;
  municipalitySubdivision?: string;
  municipalitySecondarySubdivision?: string;
  neighbourhood?: string;
  municipality?: string;
  countrySecondarySubdivision?: string;
  countrySubdivision?: string;
  postalCode?: string;
  countryCode?: string;
  countryCodeISO3?: string;
  country?: string;
}

interface TomTomPosition {
  lat?: number;
  lon?: number;
}

interface TomTomSearchResult {
  id?: string;
  type?: string;
  dist?: number;
  score?: number;
  poi?: { name?: string };
  address?: TomTomAddress;
  position?: TomTomPosition;
}

interface TomTomSearchResponse {
  results?: TomTomSearchResult[];
}

interface TomTomReverseResponse {
  addresses?: Array<{
    address?: TomTomAddress;
    position?: string;
  }>;
}

interface TomTomRouteResponse {
  routes?: Array<{
    summary?: {
      lengthInMeters?: number;
      travelTimeInSeconds?: number;
    };
    legs?: Array<{
      points?: Array<{ latitude?: number; longitude?: number }>;
    }>;
  }>;
}

function apiKey(): string {
  return String(process.env.TOMTOM_API_KEY || "").trim();
}

function language(): string {
  return String(process.env.TOMTOM_MAP_LANGUAGE || process.env.MAP_LANGUAGE || "en-GB").trim();
}

function countrySet(): string {
  return String(process.env.TOMTOM_COUNTRY_SET || process.env.MAP_COUNTRY_CODE || "PK").trim().toUpperCase();
}

function cleanPart(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 240) : "";
}

function distinctParts(parts: string[]): string[] {
  const seen = new Set<string>();
  return parts.filter(part => {
    const id = part.toLowerCase();
    if (!id || seen.has(id)) return false;
    seen.add(id); return true;
  });
}

// The provider sometimes returns only locality in freeformAddress even
// though the response includes a real street and house number separately.
export function toReverseAddress(address: TomTomAddress): GeoReverseAddress | null {
  const street = cleanPart(address.streetName);
  const streetNumber = cleanPart(address.streetNumber);
  const city = cleanPart(address.municipality);
  const area = cleanPart(address.neighbourhood) || cleanPart(address.municipalitySubdivision) || cleanPart(address.municipalitySecondarySubdivision) || cleanPart(address.countrySecondarySubdivision);
  const province = cleanPart(address.countrySubdivision);
  const postcode = cleanPart(address.postalCode);
  const rawCountry = cleanPart(address.countryCode).toUpperCase();
  const countryCode = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : undefined;
  const freeform = cleanPart(address.freeformAddress);
  const streetLine = [streetNumber, street].filter(Boolean).join(" ");
  const expected = distinctParts([streetLine, area, city, cleanPart(address.countrySecondarySubdivision), province, postcode, cleanPart(address.country)]);
  const missing = expected.filter(part => !freeform.toLowerCase().includes(part.toLowerCase()));
  // Structured street first. Preserve freeform wording if it already
  // contains the street, but retain genuine absent locality and postal data.
  const label = distinctParts([...(streetLine && !freeform.toLowerCase().includes(streetLine.toLowerCase()) ? [streetLine] : []), freeform, ...missing.filter(part => part !== streetLine)]).join(", ");
  const structured = expected.join(", ");
  const text = label || structured;
  if (text.length < 3) return null;
  return {
    address: text, street: street || undefined, streetNumber: streetNumber || undefined,
    city: city || undefined, area: area || undefined, province: province || undefined, countryCode, postcode: postcode || undefined,
    precision: street && streetNumber ? "building" : street ? "street" : area ? "area" : city ? "city" : "region",
  };
}

function buildAddressLabel(address: TomTomAddress): string {
  return toReverseAddress(address)?.address || "";
}

export function toResult(result: TomTomSearchResult): GeoResult | null {
  const lat = result.position?.lat ?? NaN;
  const lng = result.position?.lon ?? NaN;
  if (!validCoordinate(lat, lng)) return null;
  const address = result.address || {};
  const addressLabel = buildAddressLabel(address);
  const placeName = typeof result.poi?.name === "string" ? result.poi.name.trim().slice(0, 160) : "";
  const label = placeName && !addressLabel.toLocaleLowerCase().includes(placeName.toLocaleLowerCase()) ? [placeName, addressLabel].filter(Boolean).join(", ") : addressLabel;
  const primary = String(placeName || [address.streetNumber, address.streetName].filter(Boolean).join(" ") || address.municipalitySubdivision || address.municipality || "").trim();
  if (label.length < 3 || primary.length < 1) return null;
  const secondary = [
    address.neighbourhood,
    address.municipalitySubdivision,
    address.municipalitySecondarySubdivision,
    address.municipality,
    address.countrySecondarySubdivision,
    address.countrySubdivision,
    address.postalCode,
  ]
    .filter((value, index, values): value is string => Boolean(value) && value !== primary && values.indexOf(value) === index)
    .join(", ");
  return {
    placeId: `tomtom:${result.id || `${lat.toFixed(6)}:${lng.toFixed(6)}`}`,
    label,
    primary,
    secondary,
    lat,
    lng,
    city: address.municipality,
    area: address.neighbourhood || address.municipalitySubdivision || address.municipalitySecondarySubdivision || address.countrySecondarySubdivision,
    province: address.countrySubdivision,
    countryCode: String(address.countryCode || process.env.MAP_COUNTRY_CODE || "PK").toUpperCase(),
    postcode: address.postalCode,
    precision: address.streetName && address.streetNumber ? "building" : address.streetName && result.type !== "POI" ? "street" : result.type === "POI" ? precisionFromText(result.type) : toReverseAddress(address)?.precision || precisionFromText(result.type),
    source: "tomtom",
    ...(Number.isFinite(result.dist) ? { distanceKm: Math.round((Number(result.dist) / 1000) * 10) / 10 } : {}),
  };
}

// Explicit house and street queries are not generic POI queries.
export function structuredHouseAddress(query: string): Record<string, string> | null {
  const parts = query.split(",").map(part => part.trim()).filter(Boolean);
  const house = parts[0]?.match(/^(?:house|h(?:ouse)?\.?\s*no\.?|makan)\s*#?\s*([\p{L}\d/-]+)$/iu);
  const street = parts[1]?.match(/^(?:(?:street|st\.?|gali|lane|road)\s+.+)$/iu);
  if (!house || !street || parts.length < 3) return null;
  const locality = parts.slice(2).filter(part => !/^pakistan$/i.test(part));
  if (!locality.length) return null;
  const municipality = locality[locality.length - 1];
  const subdivision = locality.slice(0, -1).join(", ");
  return { streetNumber: house[1], streetName: street[0], municipality,
    ...(subdivision ? { municipalitySubdivision: subdivision } : {}) };
}

async function search(request: SearchRequest): Promise<GeoResult[]> {
  const key = apiKey();
  if (!key) return [];
  const structured = structuredHouseAddress(request.query);
  if (structured) {
    const addressUrl = new URL(`${baseUrl("TOMTOM_BASE_URL", "https://api.tomtom.com")}/search/2/structuredGeocode.json`);
    for (const [param, value] of Object.entries({ ...structured, key, countryCode: countrySet().split(",")[0], language: language(), limit: String(Math.min(12, Math.max(1, request.limit))) })) addressUrl.searchParams.set(param, value);
    try {
      const response = await fetchWithTimeout(addressUrl.toString(), { headers: { Accept: "application/json" } }, 2500);
      if (response.ok) {
        const data = await readBoundedUpstreamJson(response, MAP_JSON_MAX_BYTES) as TomTomSearchResponse;
        const exact = (data.results || []).filter(result => cleanPart(result.address?.streetNumber).toLowerCase() === structured.streetNumber.toLowerCase()
          && cleanPart(result.address?.streetName).toLowerCase() === structured.streetName.toLowerCase())
          .map(toResult).filter((result): result is GeoResult => Boolean(result));
        if (exact.length) return exact;
      } else await discardUpstreamBody(response);
    } catch { /* Bounded fuzzy fallback retains landmark and partial-street results. */ }
  }
  const url = new URL(`${baseUrl("TOMTOM_BASE_URL", "https://api.tomtom.com")}/search/2/search/${encodeURIComponent(request.query)}.json`);
  url.searchParams.set("key", key);
  url.searchParams.set("countrySet", countrySet());
  url.searchParams.set("language", language());
  url.searchParams.set("limit", String(Math.min(100, Math.max(1, request.limit))));
  url.searchParams.set("typeahead", "true");
  if (request.bias && validCoordinate(request.bias.lat, request.bias.lng)) {
    url.searchParams.set("lat", String(request.bias.lat));
    url.searchParams.set("lon", String(request.bias.lng));
  }
  const response = await fetchWithTimeout(url.toString(), { headers: { Accept: "application/json" } });
  if (!response.ok) { await discardUpstreamBody(response); return []; }
  const data = (await readBoundedUpstreamJson(response, MAP_JSON_MAX_BYTES)) as TomTomSearchResponse;
  return Array.isArray(data.results)
    ? data.results.map(toResult).filter((result): result is GeoResult => Boolean(result))
    : [];
}

async function reverseDetails({ lat, lng, timeoutMs }: ReverseRequest): Promise<GeoReverseAddress | null> {
  const key = apiKey();
  if (!key) return null;
  const url = new URL(`${baseUrl("TOMTOM_BASE_URL", "https://api.tomtom.com")}/search/2/reverseGeocode/${lat},${lng}.json`);
  url.searchParams.set("key", key);
  url.searchParams.set("language", language());
  url.searchParams.set("returnSpeedLimit", "false");
  url.searchParams.set("allowFreeformNewline", "false");
  const response = await fetchWithTimeout(url.toString(), { headers: { Accept: "application/json" } }, timeoutMs ?? 3500);
  if (!response.ok) { await discardUpstreamBody(response); return null; }
  const data = (await readBoundedUpstreamJson(response, MAP_JSON_MAX_BYTES)) as TomTomReverseResponse;
  const address = data.addresses?.[0]?.address;
  if (!address) return null;
  return toReverseAddress(address);
}

async function reverse(request: ReverseRequest): Promise<string | null> {
  return (await reverseDetails(request))?.address || null;
}


// Nearby POIs are descriptive landmarks, not a replacement for GPS or the
// reverse-geocoded street address. Only trust provider coordinates within the
// requested radius, and label the result as nearby rather than an exact place.
export function closestLandmark(results: TomTomSearchResult[], lat: number, lng: number): GeoLandmark | null {
  if (!validCoordinate(lat, lng)) return null;
  return results.slice(0, 10).map(result => {
    const name = typeof result.poi?.name === "string" ? result.poi.name.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160) : "";
    const position = result.position;
    if (!name || name.length < 3 || !position || typeof position.lat !== "number" || typeof position.lon !== "number" || !validCoordinate(position.lat, position.lon)) return null;
    const distanceMeters = Math.round(haversineKm(lat, lng, position.lat, position.lon) * 1000);
    return distanceMeters <= 150 ? { name, distanceMeters } : null;
  }).filter((result): result is GeoLandmark => result !== null).sort((a, b) => a.distanceMeters - b.distanceMeters)[0] || null;
}

async function nearbyLandmark({ lat, lng }: { lat: number; lng: number }): Promise<GeoLandmark | null> {
  const key = apiKey();
  if (!key || !validCoordinate(lat, lng)) return null;
  const url = new URL(`${baseUrl("TOMTOM_BASE_URL", "https://api.tomtom.com")}/search/2/nearbySearch/.json`);
  for (const [param, value] of Object.entries({ key, lat: String(lat), lon: String(lng), radius: "150", limit: "10", language: language(), countrySet: countrySet() })) url.searchParams.set(param, value);
  const response = await fetchWithTimeout(url.toString(), { headers: { Accept: "application/json" } }, 3000);
  if (!response.ok) { await discardUpstreamBody(response); return null; }
  const data = await readBoundedUpstreamJson(response, MAP_JSON_MAX_BYTES) as TomTomSearchResponse;
  return closestLandmark(Array.isArray(data.results) ? data.results : [], lat, lng);
}

async function directions(request: {
  originLat: number;
  originLng: number;
  destLat: number;
  destLng: number;
}): Promise<DirectionsResult | null> {
  const key = apiKey();
  if (!key) return null;
  const locations = `${request.originLat},${request.originLng}:${request.destLat},${request.destLng}`;
  const url = new URL(`${baseUrl("TOMTOM_BASE_URL", "https://api.tomtom.com")}/routing/1/calculateRoute/${locations}/json`);
  url.searchParams.set("key", key);
  url.searchParams.set("routeType", String(process.env.TOMTOM_ROUTE_TYPE || "fastest"));
  url.searchParams.set("traffic", envBool("TOMTOM_TRAFFIC_ENABLED", true) ? "true" : "false");
  url.searchParams.set("travelMode", String(process.env.TOMTOM_TRAVEL_MODE || "car"));
  url.searchParams.set("routeRepresentation", "polyline");
  url.searchParams.set("instructionsType", "none");
  url.searchParams.set("language", language());
  const response = await fetchWithTimeout(url.toString(), { headers: { Accept: "application/json" } });
  if (!response.ok) { await discardUpstreamBody(response); return null; }
  const data = (await readBoundedUpstreamJson(response, MAP_JSON_MAX_BYTES)) as TomTomRouteResponse;
  const route = data.routes?.[0];
  if (!route) return null;
  const polyline = (route.legs || [])
    .flatMap((leg) => leg.points || [])
    .map((point) => ({ latitude: Number(point.latitude), longitude: Number(point.longitude) }))
    .filter((point) => validCoordinate(point.latitude, point.longitude));
  if (polyline.length < 2) return null;
  return {
    polyline,
    distanceKm: Number.isFinite(route.summary?.lengthInMeters) ? Number(route.summary?.lengthInMeters) / 1000 : null,
    durationMin: Number.isFinite(route.summary?.travelTimeInSeconds) ? Math.ceil(Number(route.summary?.travelTimeInSeconds) / 60) : null,
    source: "tomtom",
  };
}

export const tomtomProvider: MapOperationProvider = { id: "tomtom", search, reverse, reverseDetails, nearbyLandmark, directions };
