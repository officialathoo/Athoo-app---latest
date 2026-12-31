import type { GeoReverseAddress, MapOperationProvider, ReverseRequest } from "./types.ts";

const clean = (value: unknown, max = 200): string | undefined => {
  if (typeof value !== "string") return;
  const text = value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return text || undefined;
};

export function normalizeReverseAddress(value: unknown): GeoReverseAddress | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const address = clean(input.address, 500);
  if (!address || address.length < 3 || /^[-+]?\d+(?:\.\d+)?,\s*[-+]?\d+(?:\.\d+)?$/.test(address)) return null;
  const country = clean(input.countryCode)?.toUpperCase();
  const precision = typeof input.precision === "string" && ["building","street","area","city","region"].includes(input.precision) ? input.precision as GeoReverseAddress["precision"] : undefined;
  return { address, streetNumber: clean(input.streetNumber, 40), street: clean(input.street), name: clean(input.name),
    city: clean(input.city), area: clean(input.area), province: clean(input.province), postcode: clean(input.postcode, 32),
    countryCode: country && /^[A-Z]{2}$/.test(country) ? country : undefined, precision };
}

export async function readReverseAddress(provider: MapOperationProvider | undefined | null, request: ReverseRequest): Promise<GeoReverseAddress | null> {
  try {
    if (provider?.reverseDetails) return normalizeReverseAddress(await provider.reverseDetails(request));
    if (provider?.reverse) return normalizeReverseAddress({address: await provider.reverse(request)});
  } catch {
    // A failed upstream is not a valid address. The configured fallback can still work.
  }
  return null;
}

/** Bounded single-flight: duplicate rounded coordinates share the same
 * upstream work. Do not add an unbounded queue when every key is distinct. */
export function createReverseFlight<T>(limit = 64) {
  const pending = new Map<string, Promise<T>>();
  return {
    run(key: string, work: () => Promise<T>): Promise<T> | null {
      const existing = pending.get(key);
      if (existing) return existing;
      if (pending.size >= limit) return null;
      const promise = Promise.resolve().then(work).finally(() => { if (pending.get(key) === promise) pending.delete(key); });
      pending.set(key, promise);
      return promise;
    },
  };
}
