/**
 * One bounded, process-local cache entry for a caller-independent public read.
 * Invalidating also detaches an older in-flight read so it cannot refill the cache.
 */
export function createPublicReadCache<T>(load: () => Promise<T>, ttlMs: number) {
  let entry: { value: T; expiresAt: number } | undefined;
  let active: Promise<T> | undefined;

  return {
    async read(enabled: boolean): Promise<{ value: T; state: "hit" | "store" | "coalesced" | "bypass" }> {
      if (!enabled || ttlMs <= 0) return { value: await load(), state: "bypass" };
      if (entry && entry.expiresAt > Date.now()) return { value: entry.value, state: "hit" };
      if (active) return { value: await active, state: "coalesced" };

      const request = load();
      active = request;
      try {
        const value = await request;
        if (active === request) {
          const ttl = Math.max(1, Math.round(ttlMs * (0.85 + Math.random() * 0.3)));
          entry = { value, expiresAt: Date.now() + ttl };
        }
        return { value, state: "store" };
      } finally {
        if (active === request) active = undefined;
      }
    },
    invalidate() {
      entry = undefined;
      active = undefined;
    },
  };
}
