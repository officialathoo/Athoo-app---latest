export type CoordinateQuery =
  | { kind: "coordinate"; latitude: number; longitude: number }
  | { kind: "invalid" }
  | { kind: "text" };

/** Decimal coordinate paste, e.g. 33.6844, 73.0479 or 33.6844 73.0479.
 * Numeric street addresses with words stay normal text queries. */
export function parseCoordinateSearch(input: string): CoordinateQuery {
  const text = input.trim().replace(/\u2212/g, "-");
  const raw = text.startsWith("(") && text.endsWith(")") ? text.slice(1, -1).trim() : text;
  const decimal = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)";
  const pair = new RegExp("^(" + decimal + ")(?:\\s*,\\s*|\\s+)(" + decimal + ")$").exec(raw);
  if (!pair) {
    // Only explicit, numeric comma-separated pairs are treated as malformed
    // coordinates. House 12, Street 3 remains a normal address search.
    return /^[\d+.,\-\s()]+$/.test(text) && text.includes(",") ? { kind: "invalid" } : { kind: "text" };
  }
  const latitude = Number(pair[1]), longitude = Number(pair[2]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return { kind: "invalid" };
  return { kind: "coordinate", latitude, longitude };
}

export function coordinateLabel(latitude: number, longitude: number): string {
  return `${latitude}, ${longitude}`;
}

type AddressLookup = {
  label: string; city?: string; area?: string; province?: string; countryCode?: string; postcode?: string;
};

export function exactCoordinateSuggestion(
  coordinate: Extract<CoordinateQuery, { kind: "coordinate" }>,
  details?: AddressLookup,
) {
  const { latitude, longitude } = coordinate;
  const exact = coordinateLabel(latitude, longitude);
  const label = details?.label?.trim();
  const usableLabel = label && parseCoordinateSearch(label).kind === "text" ? label : exact;
  return {
    placeId: "coordinates:" + exact, label: usableLabel,
    primary: usableLabel === exact ? "Dropped pin" : usableLabel, secondary: exact,
    lat: latitude, lng: longitude, city: details?.city, area: details?.area, province: details?.province,
    countryCode: details?.countryCode, postcode: details?.postcode,
    precision: "coordinate" as const, source: "coordinates",
  };
}
