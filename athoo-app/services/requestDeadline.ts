export type TimedResponse = { status: number; ok: boolean; text: string; headers: Headers };

/** Deadline covers both response headers and the entire JSON/text body. A
 * fetch implementation that ignores abort cannot leave the caller waiting. */
export async function fetchTextWithinDeadline(
  input: string,
  init: RequestInit,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
): Promise<TimedResponse> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let externalCancelled = false;
  const externalSignal = init.signal;
  let rejectDeadline: (reason: Error) => void = () => {};
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
  const cancel = () => {
    externalCancelled = true;
    rejectDeadline(new Error("Request cancelled"));
    controller.abort();
  };
  if (externalSignal?.aborted) throw new Error("Request cancelled");
  externalSignal?.addEventListener("abort", cancel, { once: true });
  timer = setTimeout(() => {
    rejectDeadline(new Error("Request timed out"));
    controller.abort();
  }, timeoutMs);

  try {
    const work = (async () => {
      const response = await fetcher(input, { ...init, signal: controller.signal });
      const text = await response.text();
      return { status: response.status, ok: response.ok, text, headers: response.headers };
    })();
    return await Promise.race([deadline, work]);
  } catch (error) {
    if (externalCancelled) throw new Error("Request cancelled");
    if (controller.signal.aborted || (error as { name?: string })?.name === "AbortError") throw new Error("Request timed out");
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", cancel);
  }
}

/** Existing policy permits one GET retry only, with jitter to avoid a
 * synchronized retry burst after network recovery. No write is retried here. */
export function readRetryDelayMs(random = Math.random): number {
  return Math.round(1200 * (0.8 + 0.4 * random()));
}

/** Callers may cancel while waiting for shared device/session work. Do not
 * cancel the shared refresh itself; only release this caller and its listener. */
export function throwIfRequestCancelled(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw new Error("Request cancelled");
}

export async function waitForRequest<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    void work.catch(() => undefined);
    throw new Error("Request cancelled");
  }
  let reject: (reason: Error) => void = () => {};
  const cancelled = new Promise<never>((_, fail) => { reject = fail; });
  const abort = () => reject(new Error("Request cancelled"));
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const result = await Promise.race([work, cancelled]);
    throwIfRequestCancelled(signal);
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Cancel a scheduled GET retry immediately on navigation/session cleanup. */
export function abortableRetryDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("Request cancelled")); return; }
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => { cleanup(); reject(new Error("Request cancelled")); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}
