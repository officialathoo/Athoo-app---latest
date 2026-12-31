/** Bound the whole lookup, including token refresh and transport retries. */
export function withinAddressDeadline<T>(timeoutMs: number, parent: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  if (parent?.aborted) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const controller = new AbortController();
    let settled = false;
    const finish = (value?: T, cancel = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
      if (cancel) controller.abort();
      resolve(value);
    };
    const onAbort = () => finish(undefined, true);
    const timer = setTimeout(onAbort, timeoutMs);
    parent?.addEventListener("abort", onAbort, { once: true });
    void Promise.resolve().then(() => settled ? undefined : work(controller.signal)).then(value => finish(value), () => finish(undefined));
  });
}
