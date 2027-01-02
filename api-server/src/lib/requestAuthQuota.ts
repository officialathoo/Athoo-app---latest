import { createHmac } from "node:crypto";

type RequestWithAuth = { headers: { authorization?: string } };
type IdentityClaims = { userId: string; tokenType?: string; sessionId?: string };

/** Memoize only within this request, and only for the identical header. Never
 * share verification results across requests or cache revocation decisions. */
export function createRequestTokenReader<T extends IdentityClaims>(verify: (token: string) => T | null) {
  const results = new WeakMap<RequestWithAuth, { header: string | undefined; claims: T | null }>();
  return (request: RequestWithAuth): T | null => {
    const header = request.headers.authorization;
    const existing = results.get(request);
    if (existing && existing.header === header) return existing.claims;
    const token = typeof header === "string" && /^Bearer [^\s]+$/.test(header) ? header.slice(7) : null;
    const claims = token ? verify(token) : null;
    results.set(request, { header, claims });
    return claims;
  };
}

/** Stable account budget across refreshes/devices/IPs; invalid credentials
 * share the caller's normalized IP budget rather than allocating random keys.
 * Signature validation is required before trusting any account identifier. */
export function signedAuthQuotaKey(scope: string, claims: IdentityClaims | null, ip: string, secret: string): string {
  const account = claims?.tokenType === "access" && claims.sessionId && claims.userId
    ? ["account", claims.userId]
    : claims?.tokenType === "purpose" && claims.sessionId && claims.userId
      ? ["account", claims.userId]
      : ["ip", ip];
  return scope + ":" + createHmac("sha256", secret)
    .update(JSON.stringify(["athoo-request-quota-v1", scope, ...account])).digest("base64url");
}
