type ObjectReadGrant = { token: string; expiresInSeconds: number };

export function createObjectReadGrantCache() {
  let generation = 0;
  let pending: Promise<ObjectReadGrant> | null = null;
  let cached: { grant: ObjectReadGrant; usableUntil: number } | null = null;

  return {
    reset() {
      generation += 1;
      pending = null;
      cached = null;
    },
    read(load: () => Promise<ObjectReadGrant>) {
      if (cached && cached.usableUntil > Date.now()) return Promise.resolve(cached.grant);
      if (pending) return pending;

      const requestedGeneration = generation;
      const startedAt = Date.now();
      pending = load().then((grant) => {
        if (generation !== requestedGeneration) throw new Error("The image session changed.");
        if (grant.token && Number.isFinite(grant.expiresInSeconds)) {
          const seconds = Math.min(120, grant.expiresInSeconds);
          cached = { grant, usableUntil: startedAt + Math.max(0, seconds - 20) * 1000 };
        }
        return grant;
      }).finally(() => {
        if (generation === requestedGeneration) pending = null;
      });
      return pending;
    },
  };
}
