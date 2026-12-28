/** Single worker poll at a time; a local wake cancels the idle timer but never
 * overlaps an existing claim. A shutdown waits for the in-flight claim. */
export function createQueuePollScheduler(options: {
  poll: () => Promise<void>;
  delay: () => number;
  onError: (error: unknown) => void;
}) {
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let wakeRequested = false;

  function schedule(delay: number): void {
    if (!running) return;
    if (pending) {
      if (delay === 0) wakeRequested = true;
      return;
    }
    if (timer) {
      if (delay !== 0) return;
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (!running) return;
      // Begin from a promise callback so pending is recorded before poll runs.
      pending = Promise.resolve().then(options.poll).catch(options.onError);
      void pending.finally(() => {
        pending = undefined;
        const immediate = wakeRequested;
        wakeRequested = false;
        schedule(immediate ? 0 : options.delay());
      });
    }, delay);
    timer.unref?.();
  }

  return {
    start() { if (!running) { running = true; schedule(0); } },
    wake() { schedule(0); },
    stop() {
      running = false;
      wakeRequested = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    isPolling() { return pending !== undefined; },
  };
}
