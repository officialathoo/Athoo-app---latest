// Normalise the Android/iOS picker contract across installed native runtimes.
// An asset ID, filename, remote URL or empty string is not a readable file.
export const UNREADABLE_MEDIA_MESSAGE = "This selected file could not be opened. Choose the original downloaded photo or video from your gallery, or take a new one.";

export function localMediaUri(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const uri = value.trim();
  if (!uri || /[\x00-\x1f\x7f]/.test(uri)) return null;
  if (uri.startsWith("/") && !uri.startsWith("//")) return "file://" + uri;
  if (/^(?:file|content|ph|assets-library):\/\/[^\s]/i.test(uri)) return uri;
  if (/^blob:[^\s]+$/i.test(uri) || /^data:(?:image|video)\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(uri)) return uri;
  return null;
}

type MediaAsset = Record<string, unknown> & { uri: string };
export type NormalizedPicker = { canceled: true; assets: null } | { canceled: false; assets: MediaAsset[] };

export function normalizePickedMedia(result: unknown): NormalizedPicker | null {
  if (!result || typeof result !== "object") return null;
  const picked = result as Record<string, unknown>;
  if (picked.canceled === true || picked.cancelled === true) return { canceled: true, assets: null };
  if (picked.canceled !== false && picked.cancelled !== false) return null;
  const raw = Array.isArray(picked.assets) ? picked.assets : [picked];
  if (!raw.length) return null;
  const assets: MediaAsset[] = [];
  for (const value of raw) {
    if (!value || typeof value !== "object") return null;
    const asset = value as Record<string, unknown>;
    const uri = localMediaUri(asset.uri);
    if (!uri) return null;
    assets.push({ ...asset, uri });
  }
  return { canceled: false, assets };
}
