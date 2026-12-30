type PinKind = "selected" | "provider" | "customer" | "job" | "live" | undefined;

export function pinMetrics(kind: PinKind) {
  if (kind === "live") return { width: 26, height: 26, priority: 5 };
  if (kind === "selected" || kind === undefined) return { width: 36, height: 46, priority: 4 };
  if (kind === "customer") return { width: 29, height: 37, priority: 3 };
  if (kind === "job") return { width: 29, height: 37, priority: 2 };
  return { width: 23, height: 30, priority: 1 };
}

export function pinPosition(x: number, y: number, kind: PinKind) {
  const { width, height, priority } = pinMetrics(kind);
  // The visible pointer tip, not the center of the icon, marks the coordinate.
  return { left: x - width / 2, top: y - (kind === "live" ? height / 2 : height), width, height, priority };
}

export function showSelectedPin(selected: { latitude: number; longitude: number } | null | undefined, user: { latitude: number; longitude: number } | null | undefined, selectedIsCurrentLocation: boolean): boolean {
  return Boolean(selected && (!selectedIsCurrentLocation || !user || selected.latitude !== user.latitude || selected.longitude !== user.longitude));
}
