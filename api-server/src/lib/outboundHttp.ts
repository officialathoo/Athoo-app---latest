// Use only deployment-configured upstream origins, not arbitrary user URLs.
// Reject redirects so configured provider credentials and request bodies cannot
// be forwarded to another host. Keep the deadline active through body reads,
// not just until headers arrive. AbortSignal.timeout uses an unreferenced timer.
export async function fetchConfiguredUpstream(
  url: string,
  init: RequestInit = {},
  timeoutMs = 6_000,
): Promise<Response> {
  let upstream: URL;
  try { upstream = new URL(url); } catch { throw new Error("Invalid configured upstream URL"); }
  if (!["http:", "https:"].includes(upstream.protocol) || upstream.username || upstream.password) {
    throw new Error("Invalid configured upstream URL");
  }
  const duration = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(120_000, Math.trunc(timeoutMs))) : 6_000;
  const deadline = AbortSignal.timeout(duration);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  // Direct private HTTP adapters, where deliberately configured by an
  // operator, retain compatibility; redirects are never trusted.
  return fetch(upstream, { ...init, redirect: "error", signal });
}

export function upstreamResponseBudget(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(16 * 1024 * 1024, Math.max(64 * 1024, Math.trunc(parsed)))
    : fallback;
}
export const MAP_JSON_MAX_BYTES = upstreamResponseBudget(process.env.MAP_JSON_MAX_BYTES, 8 * 1024 * 1024);
export const PROVIDER_JSON_MAX_BYTES = upstreamResponseBudget(process.env.PROVIDER_JSON_MAX_BYTES, 2 * 1024 * 1024);

export class UpstreamBodyLimitError extends Error {
  constructor() {
    super("Upstream response exceeded size limit");
    this.name = "UpstreamBodyLimitError";
  }
}

// Cancel responses whose contents are not required (including error statuses).
// Ignore cancellation errors: the original status/exception is authoritative.
export async function discardUpstreamBody(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch { /* already aborted/consumed */ }
}

// Check the actual decoded stream as well as the declared size. Content-Length
// alone cannot bound chunked responses or inflated compressed bodies.
export async function readBoundedUpstreamBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    await discardUpstreamBody(response);
    throw new RangeError("Invalid upstream response budget");
  }
  const length = response.headers.get("content-length");
  if (length !== null && /^\d+$/.test(length) && Number(length) > maxBytes) {
    await discardUpstreamBody(response);
    throw new UpstreamBodyLimitError();
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  let output = new Uint8Array(0);
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxBytes - bytes) throw new UpstreamBodyLimitError();
      if (value.byteLength) {
        const required = bytes + value.byteLength;
        if (output.length < required) {
          const expanded = new Uint8Array(Math.min(maxBytes, Math.max(required, output.length * 2)));
          expanded.set(output);
          output = expanded;
        }
        output.set(value, bytes);
        bytes = required;
      }
    }
  } catch (error) {
    try { await reader.cancel(); } catch { /* preserve original failure */ }
    throw error;
  } finally {
    reader.releaseLock();
  }
  return output.subarray(0, bytes);
}

export async function readBoundedUpstreamText(response: Response, maxBytes = PROVIDER_JSON_MAX_BYTES): Promise<string> {
  return new TextDecoder().decode(await readBoundedUpstreamBody(response, maxBytes));
}

export async function readBoundedUpstreamJson(response: Response, maxBytes = PROVIDER_JSON_MAX_BYTES): Promise<unknown> {
  return JSON.parse(await readBoundedUpstreamText(response, maxBytes));
}

// Placeholders may only occur after the literal authority. This prevents a
// search term, coordinate or API-key substitution from changing the destination.
export function fixedTemplateOrigin(template: string): string {
  const match = /^(https?:\/\/)([^/?#]+)(?:[/?#]|$)/i.exec(template);
  if (!match || /[{}@\\\s\x00-\x1f\x7f]/.test(match[2]) || /[\\\x00-\x1f\x7f]/.test(template)) {
    throw new Error("Upstream template requires a fixed HTTP(S) origin");
  }
  let parsed: URL;
  try { parsed = new URL(match[1] + match[2]); } catch { throw new Error("Invalid upstream template origin"); }
  if (parsed.username || parsed.password || !parsed.hostname) {
    throw new Error("Invalid upstream template origin");
  }
  return parsed.origin;
}

export function expandFixedOriginTemplate(
  template: string,
  values: Record<string, string | number | boolean | undefined>,
): string {
  const origin = fixedTemplateOrigin(template);
  const output = template.replace(/\{([^{}]+)\}/g, (token, key: string) =>
    Object.hasOwn(values, key) ? encodeURIComponent(String(values[key] ?? "")) : token,
  );
  let destination: URL;
  try { destination = new URL(output); } catch { throw new Error("Invalid expanded upstream URL"); }
  if (destination.origin !== origin) throw new Error("Upstream template changed origin");
  return output;
}
