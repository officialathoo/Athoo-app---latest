/** Retry only the fenced persistence operation, never the job's external
 * side effect. On an uncertain commit the same lease update is safe to repeat. */
export async function retryQueueFinalization<T>(
  operation: () => Promise<T>,
  wait: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  random = Math.random,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (attempt >= 2) throw error;
      await wait(Math.round((80 * 2 ** attempt) * (0.8 + 0.4 * random())));
    }
  }
}

/** Never persist untrusted provider response bodies, request data, credentials
 * or stack traces as queue diagnostics. Keep job ID/name in structured logs. */
export function queueFailureLabel(error: unknown): string {
  const value = error as { name?: unknown; code?: unknown } | null;
  const name = typeof value?.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(value.name) ? value.name : "Error";
  const code = typeof value?.code === "string" && /^[A-Z0-9_]{1,32}$/.test(value.code) ? value.code : null;
  return `Job operation failed (${name}${code ? ":" + code : ""})`;
}
