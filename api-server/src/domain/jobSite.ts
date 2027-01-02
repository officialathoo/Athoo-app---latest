/** The stored, selected service pin is authoritative. Legacy bookings may
 * have only the customer pair; never combine fields from distinct pairs. */
export function jobCoordinatePair(lat: unknown, lng: unknown): { lat: number; lng: number } | null {
  const number = (value: unknown) =>
    typeof value === "number" ? value :
      typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()) ? Number(value) : NaN;
  const latitude = number(lat), longitude = number(lng);
  return Number.isFinite(latitude) && Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? { lat: latitude, lng: longitude } : null;
}

export function bookingJobSite(booking: {
  pickedLat?: unknown; pickedLng?: unknown; customerLat?: unknown; customerLng?: unknown;
}) {
  return jobCoordinatePair(booking.pickedLat, booking.pickedLng) ??
    jobCoordinatePair(booking.customerLat, booking.customerLng);
}

export function boundedArrivalSetting(value: string | undefined, fallback: number, min: number, max: number) {
  const number = value?.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

/** Arrival is intentionally a small job-site geofence, even if a legacy
 * deployment still has the previous 1 km / 250 m environment values. */
export function bookingArrivalPolicy(radiusKm?: string, accuracyMeters?: string) {
  const radiusMeters = Math.round(boundedArrivalSetting(radiusKm, 0.1, 0.05, 0.1) * 1000);
  const maxAccuracyMeters = Math.round(boundedArrivalSetting(accuracyMeters, 50, 25, 50));
  return { radiusMeters, maxAccuracyMeters };
}
