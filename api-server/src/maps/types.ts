export type GeoPrecision = "building" | "street" | "area" | "city" | "region";

export interface GeoResult {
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
  precision: GeoPrecision;
  source: string;
  distanceKm?: number;
}

export interface SearchRequest {
  query: string;
  limit: number;
  bias?: { lat: number; lng: number };
}

export interface GeoLandmark {
  name: string;
  distanceMeters: number;
}

/** Additive reverse-geocode contract. Coordinates remain the caller's pin. */
export interface GeoReverseAddress {
  address: string;
  streetNumber?: string;
  street?: string;
  name?: string;
  city?: string;
  area?: string;
  province?: string;
  countryCode?: string;
  postcode?: string;
  precision?: GeoPrecision;
}

export interface ReverseRequest {
  lat: number;
  lng: number;
  timeoutMs?: number;
}

export interface DirectionsRequest {
  originLat: number;
  originLng: number;
  destLat: number;
  destLng: number;
}

export interface DirectionsResult {
  polyline: { latitude: number; longitude: number }[];
  distanceKm: number | null;
  durationMin: number | null;
  source: string;
}

export interface MapOperationProvider {
  readonly id: string;
  search?(request: SearchRequest): Promise<GeoResult[]>;
  reverse?(request: ReverseRequest): Promise<string | null>;
  reverseDetails?(request: ReverseRequest): Promise<GeoReverseAddress | null>;
  nearbyLandmark?(request: ReverseRequest): Promise<GeoLandmark | null>;
  directions?(request: DirectionsRequest): Promise<DirectionsResult | null>;
}
