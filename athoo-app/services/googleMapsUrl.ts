export type MapCoordinate = { latitude: number; longitude: number };

function coordinate(value: MapCoordinate): string | null {
  const { latitude, longitude } = value;
  return Number.isFinite(latitude) && Number.isFinite(longitude) &&
    latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180
    ? `${latitude},${longitude}` : null;
}

function destination(value: MapCoordinate | string): string | null {
  if (typeof value !== "string") return coordinate(value);
  const text = value.trim();
  return text.length > 0 && text.length <= 500 && !/[\u0000-\u001f\u007f]/.test(text) ? text : null;
}

/** Official, keyless Google Maps URLs. No embedded SDK or paid routing API. */
export function googleMapsUrl(action: "search" | "directions", value: MapCoordinate | string): string | null {
  const target = destination(value);
  if (!target) return null;
  const query = encodeURIComponent(target);
  return action === "directions"
    ? `https://www.google.com/maps/dir/?api=1&destination=${query}&travelmode=driving`
    : `https://www.google.com/maps/search/?api=1&query=${query}`;
}
