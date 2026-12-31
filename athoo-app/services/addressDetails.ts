// Device geocoders and server adapters have different result shapes. Keep the
// confirmed coordinates untouched, preserve actual address components, and
// never synthesize a house number or landmark that neither source returned.
export type DeviceAddress = {
  name?: string | null;
  streetNumber?: string | null;
  street?: string | null;
  district?: string | null;
  city?: string | null;
  subregion?: string | null;
  region?: string | null;
  postalCode?: string | null;
  isoCountryCode?: string | null;
  formattedAddress?: string | null;
};

export type ResolvedAddress = {
  label: string;
  hasStreetDetail: boolean;
  city?: string;
  area?: string;
  province?: string;
  countryCode?: string;
  postcode?: string;
};

export type ServerAddressDetails = {
  address?: string;
  streetNumber?: string;
  street?: string;
  name?: string;
  city?: string;
  area?: string;
  province?: string;
  countryCode?: string;
  postcode?: string;
  precision?: "building" | "street" | "area" | "city" | "region";
};

export type NearbyLandmark = { name: string; distanceMeters: number };

const coordinatesOnly = /^[-+]?\d+(?:\.\d+)?,\s*[-+]?\d+(?:\.\d+)?$/;
const streetPattern = /\b(?:street|st|road|rd|avenue|ave|lane|gali|gully|highway|boulevard|marg|shaheed|street\s*no)\b/i;
const localityPattern = /\b(?:sector|block|phase|town|colony|mohalla|housing|village|markaz|chowk|baza[ar]+)\b/i;
const buildingPattern = /\b(?:house|plot|flat|building|shop|apartment|unit|floor)\s*(?:no\.?\s*|#\s*)?[A-Z0-9]*\d/i;
const landmarkPattern = /\b(?:plaza|mall|market|school|mosque|masjid|hospital|park|centre|center|landmark|near|opposite)\b/i;

function clean(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 400) : "";
}

function key(value: string): string {
  return value.toLocaleLowerCase().replace(/[\s,.;]+/g, " ").trim();
}

function uniqueParts(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter(value => {
    const id = key(value);
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function textualPrecision(label: string): number {
  if (!label || coordinatesOnly.test(label)) return 0;
  // A numbered street is not a house number. Only rank an explicit building
  // number or a number preceding a named street as house-level evidence.
  if (buildingPattern.test(label) || /^\d+[A-Z]?\s+[^,]*\b(?:street|road|lane|avenue|gali)\b/i.test(label)) return 4;
  if (streetPattern.test(label)) return 3;
  if (landmarkPattern.test(label) || /گلی|سڑک|مسجد|اسکول|بازار/.test(label)) return 3;
  if (localityPattern.test(label) || /سیکٹر|محلہ|گاؤں/.test(label)) return 2;
  return 1;
}

export function hasUsableStreetDetail(label: string): boolean {
  return textualPrecision(clean(label)) >= 3;
}

export function isCoordinateAddress(label: string): boolean {
  return coordinatesOnly.test(clean(label));
}

export function chooseDetailedAddress(
  serverAddress: string | null | undefined,
  deviceAddress: DeviceAddress | null | undefined,
  latitude: number,
  longitude: number,
  serverDetails?: ServerAddressDetails | null,
): ResolvedAddress {
  const g = deviceAddress || {};
  const city = clean(g.city) || clean(g.subregion);
  const province = clean(g.region);
  const street = clean(g.street);
  const number = clean(g.streetNumber);
  const name = clean(g.name);
  const district = clean(g.district);
  const subregion = clean(g.subregion);
  const area = [district, subregion, localityPattern.test(name) ? name : "", street].find(part => part && key(part) !== key(city) && key(part) !== key(province)) || district || subregion || street;
  const countryCode = /^[A-Za-z]{2}$/.test(clean(g.isoCountryCode)) ? clean(g.isoCountryCode).toUpperCase() : undefined;
  const postcode = clean(g.postalCode);
  const numberAlreadyIncluded = number && (key(street) === key(number) || key(street).startsWith(key(number) + " "));
  const streetLine = street ? (number && !numberAlreadyIncluded ? number + " " + street : street) : number;
  const distinctName = name && !/^[A-Z0-9]{2,8}\+[A-Z0-9]{2,8}(?:\s|$)/i.test(name) && !coordinatesOnly.test(name) && /\p{L}{3}/u.test(name) && ![streetLine, street, number, district, subregion, city, province, postcode].some(part => part && key(part) === key(name)) ? name : "";
  const structured = uniqueParts([distinctName, streetLine, district, subregion, city, province, postcode]).join(", ");
  const formatted = clean(g.formattedAddress);
  const structuredScore = street && number ? 4 : street || distinctName ? 3 : Math.max(area && key(area) !== key(city) ? 2 : 0, textualPrecision(structured));
  const formattedScore = textualPrecision(formatted);
  // Prefer structured building/street data if a platform's formatted label
  // omitted it. Otherwise retain the richer formatted address as returned.
  const chosenDevice = formattedScore > structuredScore || (formattedScore === structuredScore && formattedScore >= 3 && formatted.length > structured.length && (!number || formatted.includes(number)) && (!street || key(formatted).includes(key(street))))
    ? { label: formatted, score: formattedScore }
    : { label: structured || formatted, score: structured ? structuredScore : formattedScore };
  const server = clean(serverDetails?.address) || clean(serverAddress);
  const serverStreet = clean(serverDetails?.street);
  const serverNumber = clean(serverDetails?.streetNumber);
  const serverLine = [serverNumber, serverStreet].filter(Boolean).join(" ");
  const serverPrecision = serverDetails?.precision;
  const serverScore = Math.max(textualPrecision(server), serverStreet && serverNumber || serverPrecision === "building" ? 4 : serverStreet || serverPrecision === "street" ? 3 : serverPrecision === "area" ? 2 : 0);
  const serverLabel = serverLine && !key(server).includes(key(serverLine)) ? uniqueParts([serverLine, server]).join(", ") : server;
  const preferServer = serverScore > chosenDevice.score || (serverScore === chosenDevice.score && ((serverStreet && !street) || !chosenDevice.label || (serverScore <= 2 && server.length > chosenDevice.label.length && key(server).includes(key(chosenDevice.label)))));
  const best = preferServer ? { label: serverLabel, score: serverScore } : chosenDevice;
  const serverCity = clean(serverDetails?.city);
  const serverCountry = clean(serverDetails?.countryCode).toUpperCase();
  const validServerCountry = /^[A-Z]{2}$/.test(serverCountry) ? serverCountry : undefined;
  const compatible = (!serverCity || !city || key(serverCity) === key(city)) &&
    (!validServerCountry || !countryCode || validServerCountry === countryCode);
  let label = best.score > 0 && best.label ? best.label : `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
  // Do not discard a genuine named place just because the server supplied a
  // more precise street number. Reject plus codes, coordinate/number labels.
  if (distinctName && (compatible || !preferServer) && !key(label).includes(key(distinctName))) label = `${distinctName}, ${label}`;
  // Reverse metadata refers to the actual pin. Prefer explicit city/locality
  // fields over an extra forward-search guess; fill missing fields only.
  const allowServer = compatible || preferServer;
  const allowDevice = compatible || !preferServer;
  return { label, hasStreetDetail: best.score >= 3,
    city: (allowServer && serverCity) || (allowDevice && city) || undefined,
    area: (allowServer && clean(serverDetails?.area)) || (allowDevice && area) || undefined,
    province: (allowServer && clean(serverDetails?.province)) || (allowDevice && province) || undefined,
    countryCode: (allowServer && validServerCountry) || (allowDevice && countryCode) || undefined,
    postcode: (allowServer && clean(serverDetails?.postcode)) || (allowDevice && postcode) || undefined };

}


// The API can return legacy nullable coordinates. Null, booleans and blank
// strings must never be coerced into a real pin at latitude/longitude zero.
export function validCoordinatePair(latitude: unknown, longitude: unknown): boolean {
  const numeric = (value: unknown) => typeof value === "number" ||
    (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()));
  if (!numeric(latitude) || !numeric(longitude)) return false;
  const lat = Number(latitude), lng = Number(longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

export function describeNearbyLandmark(address: ResolvedAddress, landmark: NearbyLandmark | null | undefined): ResolvedAddress {
  const name = clean(landmark?.name);
  if (!name || name.length < 3 || !Number.isFinite(landmark?.distanceMeters) || landmark!.distanceMeters < 0 || landmark!.distanceMeters > 150 || key(address.label).includes(key(name))) return address;
  if (isCoordinateAddress(address.label)) return address;
  return { ...address, label: `Near ${name}, ${address.label}` };
}
