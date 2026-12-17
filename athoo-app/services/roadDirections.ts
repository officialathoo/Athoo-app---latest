export type DirectionsResult = {
  polyline: { latitude: number; longitude: number }[];
  distanceKm: number | null;
  durationMin: number | null;
  source: string;
};

export const UNAVAILABLE_ROAD_ROUTE: DirectionsResult = {
  polyline: [],
  distanceKm: null,
  durationMin: null,
  source: "unavailable",
};

export function readRoadDirections(data: Partial<DirectionsResult>): DirectionsResult {
  const source = typeof data.source === "string" ? data.source.trim().replace(/-cache$/, "") : "";
  if (!source || source === "straight_line" || source === "unavailable"
    || !Array.isArray(data.polyline) || data.polyline.length < 2
    || !data.polyline.every((point) => point
      && Number.isFinite(point.latitude) && Math.abs(point.latitude) <= 90
      && Number.isFinite(point.longitude) && Math.abs(point.longitude) <= 180)) {
    return UNAVAILABLE_ROAD_ROUTE;
  }

  const validMetric = (value: number | null | undefined) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  return {
    polyline: data.polyline,
    distanceKm: validMetric(data.distanceKm),
    durationMin: validMetric(data.durationMin),
    source,
  };
}
