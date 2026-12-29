// Use only deployment-configured upstream origins, not arbitrary user URLs.
// Reject redirects so configured provider credentials and request bodies cannot
// be forwarded to another host. Keep the deadline active through body reads,
// not just until headers arrive. AbortSignal.timeout uses an unreferenced timer.
export async function fetchConfiguredUpstream(
  url: string,
  init: RequestInit = {},
  timeoutMs = 6_000,
): Promise<Response> {
  const upstream = new URL(url);
  if (!["http:", "https:"].includes(upstream.protocol) || upstream.username || upstream.password) {
    throw new Error("Invalid configured upstream URL");
  }
  const duration = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(120_000, Math.trunc(timeoutMs))) : 6_000;
  const deadline = AbortSignal.timeout(duration);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  // Direct private HTTP adapters, where deliberately configured by an
  // operator, retain compatibility; redirects are never trusted.
  return fetch(upstream, { ...init, redirect: "error", signal });
}
