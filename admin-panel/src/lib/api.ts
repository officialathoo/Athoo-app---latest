import { ADMIN_MUTATION_EVENT } from "./adminLiveState.ts";
export const API_KEY = "athoo_admin_api";
export const TOKEN_KEY = "athoo_admin_token";
export const REFRESH_TOKEN_KEY = "athoo_admin_refresh_token";
const DEVICE_ID_KEY = "athoo_admin_device_id";

const inflight = new Map<string, Promise<unknown>>();
const cache = new Map<string, { expiresAt: number; data: unknown }>();
let cacheGeneration = 0;
let sessionGeneration = 0;

function invalidateClientCache(): void {
  cacheGeneration += 1;
  cache.clear();
}

export function getAdminDeviceId(): string {
  const existing = typeof localStorage !== "undefined" ? localStorage.getItem(DEVICE_ID_KEY) : null;
  if (existing && /^[a-z0-9][a-z0-9._:-]{15,127}$/i.test(existing)) return existing.toLowerCase();
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new Error("Secure device setup is unavailable in this browser.");
  }
  const generated = typeof globalThis.crypto.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  if (typeof localStorage !== "undefined") localStorage.setItem(DEVICE_ID_KEY, generated);
  return generated;
}

/**
 * Always sanitize URL (remove trailing slash)
 */
function sanitizeBaseUrl(value: string | null | undefined): string {
  const raw = String(value || "").trim();
  return raw ? raw.replace(/\/$/, "") : "";
}

/**
 * Get API base (PRODUCTION SAFE)
 * - No localhost fallback
 * - No window.origin fallback (this was breaking your app)
 * - Always uses env or stored value
 */
export function getApiBase(): string {
  const saved = sanitizeBaseUrl(localStorage.getItem(API_KEY));

  const viteEnv = sanitizeBaseUrl(
    import.meta.env?.VITE_API_BASE_URL
  );

  // Provider-agnostic fallback: if admin and API share the same domain, use origin.
  // In dev, prefer the current page's origin (works behind Replit's same-origin
  // path-based proxy) and fall back to localhost:5000 outside a browser context.
  const fallback = import.meta.env?.DEV
    ? (typeof window !== "undefined" ? window.location.origin : "http://localhost:5000")
    : "";

  const base = saved || viteEnv || fallback;
  if (!base) {
    throw new Error("API base URL is not configured. Set VITE_API_BASE_URL or save an API base in admin settings.");
  }
  return base;
}

/**
 * Get auth token
 */
export function getToken(): string {
  return sessionStorage.getItem(TOKEN_KEY) || "";
}

/**
 * Save API base (optional manual override)
 */
export function setApiBase(url: string): void {
  const clean = sanitizeBaseUrl(url);
  const previous = sanitizeBaseUrl(localStorage.getItem(API_KEY));

  if (!clean) {
    localStorage.removeItem(API_KEY);
    if (previous) invalidateClientCache();
    return;
  }

  localStorage.setItem(API_KEY, clean);
  if (clean !== previous) invalidateClientCache();
}

/**
 * Save token
 */
export function saveToken(token: string): void {
  sessionGeneration += 1;
  const previous = sessionStorage.getItem(TOKEN_KEY) || "";
  sessionStorage.setItem(TOKEN_KEY, token);
  if (token !== previous) invalidateClientCache();
}

export function getRefreshToken(): string {
  return sessionStorage.getItem(REFRESH_TOKEN_KEY) || "";
}

export function saveSessionTokens(token: string, refreshToken: string): void {
  sessionGeneration += 1;
  writeSessionTokens(token, refreshToken);
}

function writeSessionTokens(token: string, refreshToken: string): void {
  const previousToken = sessionStorage.getItem(TOKEN_KEY) || "";
  sessionStorage.setItem(TOKEN_KEY, token);
  sessionStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
  if (token !== previousToken) invalidateClientCache();
}

/** Clear the complete admin session. */
export function clearToken(): void {
  sessionGeneration += 1;
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(REFRESH_TOKEN_KEY);
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(REFRESH_TOKEN_KEY);
  invalidateClientCache();
}

export function resolveFileDestination(pathOrUrl: string, apiBase: string): { url: string; authenticated: boolean } {
  const base = new URL(apiBase);
  const path = pathOrUrl.startsWith("/objects/") ? `/api/storage${pathOrUrl}` : pathOrUrl;
  const apiPath = base.pathname.replace(/\/+$/, "");
  const url = path.startsWith("/api/storage/objects/")
    ? new URL(`${base.origin}${apiPath}${path}`)
    : new URL(path);
  if (url.username || url.password) throw new Error("Invalid file URL");
  const authenticated = url.origin === base.origin && url.pathname.startsWith(`${apiPath}/api/storage/objects/`);
  if (!authenticated && url.protocol !== "https:") throw new Error("Invalid file URL");
  return { url: url.toString(), authenticated };
}

export async function openAuthenticatedFile(pathOrUrl: string): Promise<void> {
  const { url, authenticated } = resolveFileDestination(pathOrUrl, getApiBase());
  if (!authenticated) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  const generation = sessionGeneration;
  const token = getToken();
  const fetchFile = (fileToken: string) => fetchWithTimeout(url, {
    method: "GET",
    redirect: "error",
    headers: {
      ...(fileToken ? { Authorization: `Bearer ${fileToken}` } : {}),
      "X-Athoo-Device-Id": getAdminDeviceId(),
    },
  });
  let response = await fetchFile(token);
  if (response.status === 401 && token && await recoverUnauthorized(token, generation, true)) {
    if (generation === sessionGeneration) response = await fetchFile(getToken());
  }
  if (generation !== sessionGeneration) throw new Error("The admin session changed.");
  if (!response.ok) throw new Error(`Unable to open protected file (${response.status})`);
  const file = await response.blob();
  const inline = /^(?:image\/(?:jpeg|png|webp|gif|avif)|video\/(?:mp4|quicktime|webm))$/.test(file.type);
  const blobUrl = URL.createObjectURL(inline ? file : new Blob([file], { type: "application/octet-stream" }));
  if (inline) {
    window.open(blobUrl, "_blank", "noopener,noreferrer");
  } else {
    const download = document.createElement("a");
    download.href = blobUrl;
    download.download = new URL(url).pathname.split("/").pop() || "athoo-file";
    download.click();
  }
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
}


type RefreshOutcome = "renewed" | "expired" | "unavailable";
let activeRefresh: { generation: number; promise: Promise<RefreshOutcome> } | undefined;

function refreshAdminSession(generation: number): Promise<RefreshOutcome> {
  if (activeRefresh?.generation === generation) return activeRefresh.promise;
  const refreshToken = getRefreshToken();
  if (!refreshToken) return Promise.resolve("expired");

  const promise = (async (): Promise<RefreshOutcome> => {
    try {
      const response = await fetchWithTimeout(`${getApiBase()}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Athoo-Device-Id": getAdminDeviceId() },
        body: JSON.stringify({ refreshToken }),
      }, 60_000);
      if (generation !== sessionGeneration) return "unavailable";
      if (response.status === 401 || response.status === 403) return "expired";
      if (!response.ok) return "unavailable";
      const data = await response.json() as { token?: string; refreshToken?: string; user?: { role?: string } };
      if (generation !== sessionGeneration) return "unavailable";
      if (!data.token || !data.refreshToken) return "unavailable";
      if (data.user?.role !== "admin") return "expired";
      writeSessionTokens(data.token, data.refreshToken);
      return "renewed";
    } catch {
      return "unavailable";
    }
  })().finally(() => {
    if (activeRefresh?.promise === promise) activeRefresh = undefined;
  });
  activeRefresh = { generation, promise };
  return promise;
}

async function recoverUnauthorized(token: string, generation: number, retryAllowed: boolean): Promise<boolean> {
  if (generation !== sessionGeneration) return false;
  const refreshed = getToken() !== token
    ? "renewed"
    : retryAllowed ? await refreshAdminSession(generation) : "expired";
  if (generation !== sessionGeneration) return false;
  if (refreshed === "renewed") return retryAllowed;
  if (refreshed === "unavailable") {
    throw Object.assign(new Error("Connection interrupted. Please try again."), { code: "ADMIN_SESSION_RECONNECT" });
  }
  clearToken();
  window.location.reload();
  return false;
}

function cacheTtl(path: string, method: string): number {
  if (method !== "GET") return 0;
  // These endpoints drive live badges and read state. Client-side caching made
  // newly submitted requests and mark-read actions appear broken for up to ten
  // seconds even after React Query invalidation.
  if (/\/api\/admin\/(notifications|sidebar-counts)/.test(path)) return 0;
  if (/\/api\/(categories|settings\/public|providers|service-areas)/.test(path)) return 30_000;
  return 0;
}
async function fetchWithTimeout(input: string, init: RequestInit, timeoutMs = 30_000): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = init.signal;
  let timedOut = false;
  const forwardAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) forwardAbort();
  else externalSignal?.addEventListener("abort", forwardAbort, { once: true });
  const id = window.setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Request timeout", "TimeoutError"));
  }, Math.max(1_000, timeoutMs));
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err: any) {
    if (timedOut) throw new Error("Server is taking longer than expected. Please try again.");
    // Preserve caller-initiated AbortError so screens can silently discard stale requests.
    throw err;
  } finally {
    window.clearTimeout(id);
    externalSignal?.removeEventListener("abort", forwardAbort);
  }
}

function requestTimeoutMs(path: string, method: string): number {
  if (/\/api\/auth\/(admin-login|login|refresh)/.test(path)) return 60_000;
  if (/\/api\/admin\/(operations-inbox|sidebar-counts)/.test(path)) return 15_000;
  return method === "GET" ? 30_000 : 45_000;
}

/**
 * Main API request handler
 */
type JsonBody = Record<string, unknown> | unknown[];
type ApiOptions = Omit<RequestInit, "body"> & {
  body?: BodyInit | JsonBody | null;
  params?: Record<string, string | number | boolean | undefined>;
  timeoutMs?: number;
  _retriedAfterRefresh?: boolean;
};

export async function api<T = unknown>(
  path: string,
  options: ApiOptions = {}
): Promise<T> {
  const { params, timeoutMs, _retriedAfterRefresh, body, ...requestOptions } = options;
  const serializedBody =
    body != null &&
    typeof body === "object" &&
    !(body instanceof FormData) &&
    !(body instanceof URLSearchParams) &&
    !(body instanceof Blob) &&
    !(body instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(body) &&
    !(body instanceof ReadableStream)
      ? JSON.stringify(body)
      : body;

  const fetchOptions: RequestInit = { ...requestOptions, body: serializedBody as BodyInit | null | undefined };


  const token = getToken();
  const base = getApiBase();

  const normalizedPath = path.startsWith("/")
    ? path
    : `/${path}`;

  let url = `${base}${normalizedPath}`;

  // Query params
  if (params) {
    const qs = new URLSearchParams(
      Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null && v !== "")
        .map(([k, v]) => [k, String(v)])
    ).toString();

    if (qs) url += `?${qs}`;
  }

  const method = String(fetchOptions.method || "GET").toUpperCase();
  const sessionKey = token ? token.slice(-24) : "anonymous";
  const requestGeneration = cacheGeneration;
  const generation = sessionGeneration;
  const key = `${requestGeneration}:${sessionKey}:${method}:${url}`;
  const ttl = cacheTtl(normalizedPath, method);
  const cached = ttl ? cache.get(key) : undefined;
  if (cached && cached.expiresAt > Date.now()) return cached.data as T;
  const dedupeEligible = method === "GET" && !fetchOptions.signal;
  if (dedupeEligible && inflight.has(key)) return inflight.get(key) as Promise<T>;

  const doFetch = async (): Promise<T> => {
    const res = await fetchWithTimeout(
      url,
      {
        ...fetchOptions,
        headers: {
          "Content-Type": "application/json",
          "X-Athoo-Device-Id": getAdminDeviceId(),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(fetchOptions.headers || {}),
        },
      },
      timeoutMs ?? requestTimeoutMs(normalizedPath, method),
    );

    const text = await res.text();

    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text || "Invalid server response" };
    }

    if (!res.ok) {
      if (res.status === 401 && token && normalizedPath !== "/api/auth/refresh" && normalizedPath !== "/api/auth/admin-login") {
        const retry = await recoverUnauthorized(token, generation, !_retriedAfterRefresh);
        if (retry && generation === sessionGeneration && !fetchOptions.signal?.aborted) {
          return api<T>(path, { ...options, _retriedAfterRefresh: true });
        }
      }
      throw Object.assign(new Error(data.error || data.message || `Request failed (${res.status})`), {
        status: res.status,
        code: typeof data.code === "string" ? data.code : undefined,
      });
    }

    if (token && generation !== sessionGeneration) throw new Error("The admin session changed.");

    // A mutation, API-base change, logout or token rotation advances the
    // generation. A slow GET that started beforehand must never repopulate the
    // cache with stale data after that invalidation.
    if (ttl && requestGeneration === cacheGeneration) {
      cache.set(key, { data, expiresAt: Date.now() + ttl });
    }
    if (method !== "GET") {
      invalidateClientCache();
      if (normalizedPath.startsWith("/api/admin/") && typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new Event(ADMIN_MUTATION_EVENT));
    }
    return data as T;
  };
  const promise = doFetch().finally(() => {
    if (dedupeEligible) inflight.delete(key);
  });
  if (dedupeEligible) inflight.set(key, promise);
  return promise;
}

/**
 * Format currency (PKR)
 */
export function currency(value: number | null | undefined): string {
  return `Rs. ${Number(value || 0).toLocaleString()}`;
}

/**
 * Full date format
 */
export function formatDate(
  value: string | Date | null | undefined
): string {
  if (!value) return "—";

  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);

  return d.toLocaleString("en-PK", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/**
 * Short date format
 */
export function formatDateShort(
  value: string | Date | null | undefined
): string {
  if (!value) return "—";

  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);

  return d.toLocaleDateString("en-PK", {
    dateStyle: "medium",
  });
}

export async function createPurposeToken(purpose: "realtime" | "object-read"): Promise<string> {
  const result = await api<{ token: string }>("/api/auth/purpose-token", { method: "POST", body: { purpose } });
  return result.token;
}

// Binary exports use the same session/device checks and bounded refresh as JSON.
export async function downloadAdminExport(type: string, from: string, to: string): Promise<Blob> {
  if (!["users", "providers", "bookings", "finance", "support"].includes(type)) throw new Error("Invalid export type");
  return downloadAdminCsv(`/api/admin/export/${type}?${new URLSearchParams({ from, to })}`);
}

export function downloadAdminLeadsExport(params: { type: string; status: string; search: string; from: string; to: string }): Promise<Blob> {
  return downloadAdminCsv(`/api/admin/leads/export?${new URLSearchParams(params)}`);
}

async function downloadAdminCsv(path: string): Promise<Blob> {
  const generation = sessionGeneration;
  const token = getToken();
  const url = `${getApiBase()}${path}`;
  const request = (accessToken: string) => fetchWithTimeout(url, { headers: {
    Authorization: `Bearer ${accessToken}`, "X-Athoo-Device-Id": getAdminDeviceId(),
  } }, 30_000);
  let response = await request(token);
  if (response.status === 401 && token && await recoverUnauthorized(token, generation, true)) response = await request(getToken());
  if (generation !== sessionGeneration) throw new Error("The admin session changed.");
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `Export failed (${response.status})`);
  }
  if (!response.headers.get("content-type")?.includes("text/csv")) throw new Error("Invalid export response");
  return response.blob();
}
