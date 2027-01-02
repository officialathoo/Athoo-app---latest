import { createHash, timingSafeEqual } from "node:crypto";

// Hash both values to a fixed length before comparing; do not leak token
// contents or length through short-circuit comparisons on attacker input.
export function hasMetricsAccess(configured: string | undefined, supplied: unknown, environment: string | undefined): boolean {
  if (environment === "development" || environment === "test") return true;
  const expected = configured?.trim();
  if (!expected || typeof supplied !== "string" || !supplied.trim()) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(expected), digest(supplied.trim()));
}
