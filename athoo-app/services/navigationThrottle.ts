/** Shared navigation debounce, retaining only non-expired keys. Never keep
 * route IDs/params forever and never allocate one timer per tapped screen. */
export function createNavigationThrottle(windowMs = 300, maxKeys = 256, now = Date.now) {
  const recent = new Map<string, number>();
  let lastNow = 0;
  return {
    allow(key: string) {
      const time = now();
      if (time < lastNow) recent.clear(); // device clock was adjusted
      lastNow = time;
      for (const [old, timestamp] of recent) {
        if (time - timestamp < windowMs) break;
        recent.delete(old);
      }
      if (recent.has(key) || recent.size >= maxKeys) return false;
      recent.set(key, time);
      return true;
    },
    size: () => recent.size,
  };
}
