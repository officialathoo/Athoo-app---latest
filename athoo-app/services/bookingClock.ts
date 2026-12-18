let clockSample: { serverMs: number; localMs: number; roundTripMs: number } | undefined;

export function recordBookingServerTime(serverTime: string | undefined, requestStartedMs: number) {
  const receivedMs = performance.now();
  const timestamp = Date.parse(serverTime || "");
  const roundTripMs = receivedMs - requestStartedMs;
  if (!Number.isFinite(timestamp) || roundTripMs < 0 || roundTripMs > 3000) return;
  if (clockSample && receivedMs - clockSample.localMs < 60_000 && roundTripMs > clockSample.roundTripMs) return;
  clockSample = { serverMs: timestamp + roundTripMs / 2, localMs: receivedMs, roundTripMs };
}

export function formatBookingElapsed(startedAt: string, serverNow = clockSample
  ? clockSample.serverMs + performance.now() - clockSample.localMs
  : Date.now()): string {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return "00:00:00";
  const seconds = Math.max(0, Math.floor((serverNow - started) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, "0")).join(":");
}
