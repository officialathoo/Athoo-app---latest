/** Customer foreground acquisition. One cancellable watcher starts immediately.
 * It never substitutes persisted coordinates or an old OS sample for a new fix.
 * Providers' precise arrival/active-job flows continue to use their strict path. */
export type FreshSample = { timestamp: number; accuracy: number | null; latitude: number; longitude: number };
type Subscription = { remove(): void };
type Options<T extends FreshSample> = {
  watch: (receive: (sample: T | null) => void) => Promise<Subscription>;
  current: () => Promise<T | null>;
  timeoutMs: number;
  requiredAccuracy: number;
  maximumAccuracy: number;
  signal?: AbortSignal;
};

function usable(sample: FreshSample | null, started: number, now: number): sample is FreshSample {
  return !!sample && Number.isFinite(sample.timestamp) && sample.timestamp >= started - 1500 && sample.timestamp <= now + 1000 &&
    typeof sample.accuracy === "number" && Number.isFinite(sample.accuracy) && sample.accuracy >= 0 &&
    Number.isFinite(sample.latitude) && Math.abs(sample.latitude) <= 90 && Number.isFinite(sample.longitude) && Math.abs(sample.longitude) <= 180;
}

export function acquireForegroundFix<T extends FreshSample>(options: Options<T>): Promise<T | null> {
  if (options.signal?.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const started = Date.now();
    let best: T | null = null;
    let done = false;
    let subscription: Subscription | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const remove = (value?: Subscription) => { try { value?.remove(); } catch { /* native subscription already closed */ } };
    const finish = (cancelled = false) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      options.signal?.removeEventListener("abort", abort);
      remove(subscription);
      resolve(cancelled ? null : best);
    };
    const abort = () => finish(true);
    const deadline = setTimeout(() => finish(), options.timeoutMs);
    const receive = (sample: T | null) => {
      if (done || !usable(sample, started, Date.now())) return;
      if (!best || sample.accuracy! < best.accuracy! || (sample.accuracy === best.accuracy && sample.timestamp > best.timestamp)) best = sample;
      if (sample.accuracy! <= options.requiredAccuracy) { best = sample; finish(); return; }
      // A recent usable fix gives discovery a quick pin indoors. Give the
      // device one short refinement window instead of waiting the full limit.
      if (sample.accuracy! <= options.maximumAccuracy && !grace) {
        grace = setTimeout(() => finish(), Math.min(1200, options.timeoutMs));
      }
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    // Only use getCurrentPosition when the native watcher itself cannot start.
    // This avoids the old sequential GPS acquisition + second watcher delay.
    void Promise.resolve().then(() => done ? undefined : options.watch(receive)).then(value => {
      if (!value) return;
      if (done) remove(value);
      else subscription = value;
    }, () => {
      if (done) return;
      void Promise.resolve().then(options.current).then(sample => { receive(sample); finish(); }, () => finish());
    });
  });
}

export function foregroundLocationMessage(permission: string, lowAccuracy: boolean): string {
  if (permission === "services_disabled") return "Location services are off. Turn on Location in your phone settings, or choose an address on the map.";
  if (permission === "denied" || permission === "blocked") return "Location permission is not available. Allow Athoo to access your location, or choose an address manually.";
  if (lowAccuracy) return "Your phone returned an approximate location. Enable Precise Location or adjust the map pin to confirm the service address.";
  return "Your phone has not returned a new GPS fix yet. Try again or choose your address on the map.";
}
export function canSelectCurrentFix(accuracy: number | null): boolean {
  return typeof accuracy === "number" && Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= 80;
}
