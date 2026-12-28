// Explicitly allow only the fields accepted by the current address API and
// legacy aliases understood by canonical location parsing. Identity and
// default status are always assigned by the authenticated server transaction.
const allowed = new Set([
  "label", "address", "formattedAddress", "icon",
  "latitude", "longitude", "pickedLat", "pickedLng", "customerLat", "customerLng",
  "locationCity", "city", "locationArea", "area", "locality", "locationProvince", "province",
  "locationCountryCode", "countryCode", "isoCountryCode", "locationSource", "source",
  "locationAccuracy", "accuracy", "locationConfirmedAt", "confirmedAt",
]);

export function parseSavedAddressBody(value: unknown): (Record<string, unknown> & { label: string; icon: string }) | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !allowed.has(key))) return null;
  if (typeof input.label !== "string" || !input.label.trim() || input.label.trim().length > 100 ||
      typeof input.address !== "string" || !input.address.trim() || input.address.length > 300) return null;
  const icon = input.icon ?? "map-pin";
  if (typeof icon !== "string" || !/^[a-zA-Z0-9_-]{1,40}$/.test(icon)) return null;
  const result = { ...input, label: input.label.trim(), icon };
  return result;
}
