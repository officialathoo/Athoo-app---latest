/** Navigation and arrival refer to the same stored service location, not a
 * customer device's current GPS. Legacy fields are read as complete pairs. */
export function getBookingJobSite(booking: any): { latitude: number; longitude: number } | null {
  const number = (value: unknown) =>
    typeof value === "number" ? value :
      typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()) ? Number(value) : NaN;
  for (const pair of [
    [booking?.pickedLat, booking?.pickedLng],
    [booking?.customerLat, booking?.customerLng],
    [booking?.customerLatitude, booking?.customerLongitude],
    [booking?.lat, booking?.lng],
    [booking?.latitude, booking?.longitude],
  ]) {
    const latitude = number(pair[0]), longitude = number(pair[1]);
    if (Number.isFinite(latitude) && Number.isFinite(longitude) &&
        Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) return { latitude, longitude };
  }
  return null;
}
