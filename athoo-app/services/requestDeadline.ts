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
