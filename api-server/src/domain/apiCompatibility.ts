// A deliberately small v1 surface. Do not mount a second copy of the router:
// the alias must traverse the same rate-limit, auth and cache middleware.
// Signed media, WebSocket, financial and write paths stay on /api until
// their path-sensitive contracts have been independently certified.
export const V1_PUBLIC_READS = {
  "/api/v1/compatibility": "/api/compatibility",
  "/api/v1/categories": "/api/categories",
  "/api/v1/settings/public": "/api/settings/public",
} as const;

export function canonicalVersionedRead(method: string, url: string): string | null {
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) return null;
  const separator = url.indexOf("?");
  const path = (separator === -1 ? url : url.slice(0, separator)).replace(/\/$/, "");
  if (!Object.prototype.hasOwnProperty.call(V1_PUBLIC_READS, path)) return null;
  return V1_PUBLIC_READS[path as keyof typeof V1_PUBLIC_READS] + (separator === -1 ? "" : url.slice(separator));
}

type Platform = "android" | "ios";
type Version = [number, number, number];
type Policy = { minimumSupportedVersion: string | null; recommendedVersion: string | null };
export function parseNativeVersion(value: unknown): Version | null {
  // Only release triplets, bounded length and canonical components. Do not
  // infer a native version from an OTA commit or accept ranges or prereleases.
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(value)) return null;
  return value.split(".").map(Number) as Version;
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return 0;
}

function policy(env: NodeJS.ProcessEnv, platform: Platform): Policy {
  const prefix = "APP_" + platform.toUpperCase();
  const minimum = env[prefix + "_MIN_SUPPORTED_VERSION"];
  const recommended = env[prefix + "_RECOMMENDED_VERSION"];
  const m = parseNativeVersion(minimum), r = parseNativeVersion(recommended);
  // An invalid or inconsistent configuration must not tell users to update.
  if ((minimum && !m) || (recommended && !r) || (m && r && compare(m, r) > 0)) {
    return { minimumSupportedVersion: null, recommendedVersion: null };
  }
  return { minimumSupportedVersion: m ? minimum! : null, recommendedVersion: r ? recommended! : null };
}

export function buildCompatibilityResponse(query: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env) {
  const { platform, version } = query;
  if (Object.keys(query).some(key => key !== "platform" && key !== "version")) return null;
  if ((platform !== undefined || version !== undefined) &&
      ((platform !== "android" && platform !== "ios") || !parseNativeVersion(version))) return null;
  const policies = { android: policy(env, "android"), ios: policy(env, "ios") };
  const selected = platform === "android" || platform === "ios" ? policies[platform] : null;
  const native = parseNativeVersion(version);
  const minimum = parseNativeVersion(selected?.minimumSupportedVersion);
  const recommended = parseNativeVersion(selected?.recommendedVersion);
  const status = !selected || !native ? "unknown"
    : !minimum && !recommended ? "not_configured"
    : minimum && compare(native, minimum) < 0 ? "below_minimum"
    : recommended && compare(native, recommended) < 0 ? "update_recommended"
    : "supported";
  return {
    schemaVersion: 1,
    api: { legacyBase: "/api", legacySupported: true, version: 1, versionedBase: "/api/v1", publicReadPaths: Object.keys(V1_PUBLIC_READS) },
    // Advisory only. Claimed versions are not proof of identity/security.
    // No automatic redirects, arbitrary URLs, auth changes or offline lockouts.
    enforcement: "advisory" as const,
    policies,
    client: { platform: selected ? platform as Platform : null, version: native ? version as string : null, status },
  };
}
