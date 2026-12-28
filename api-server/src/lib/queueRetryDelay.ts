/** Bounded exponential retry delay with 0–20% downward jitter, including at
 * the capped interval. A burst of failed jobs should not retry simultaneously. */
export function queueRetryDelayMs(baseMs: number, attempts: number, random = Math.random): number {
  const base = Number.isFinite(baseMs) ? Math.max(100, Math.min(60_000, Math.trunc(baseMs))) : 500;
  const exponent = Number.isFinite(attempts) ? Math.max(0, Math.min(20, Math.trunc(attempts) - 1)) : 0;
  const bounded = Math.min(300_000, base * 2 ** exponent);
  return Math.max(100, Math.round(bounded * (0.8 + 0.2 * random())));
}
