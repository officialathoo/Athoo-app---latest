type PinKind = "selected" | "provider" | "customer" | "job" | undefined;

export function pinMetrics(kind: PinKind) {
  if (kind === "selected" || kind === undefined) return { width: 36, height: 46, priority: 4 };
  if (kind === "customer") return { width: 29, height: 37, priority: 3 };
  if (kind === "job") return { width: 29, height: 37, priority: 2 };
  return { width: 23, height: 30, priority: 1 };
}

export function pinPosition(x: number, y: number, kind: PinKind) {
  const { width, height, priority } = pinMetrics(kind);
  // The visible pointer tip, not the center of the icon, marks the coordinate.
  return { left: x - width / 2, top: y - height, width, height, priority };
}
