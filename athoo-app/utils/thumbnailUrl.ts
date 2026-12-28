// Only unsigned, versioned Cloudinary delivery URLs may be transformed.
// Do not use the platform URL polyfill on the image rendering hot path.
export function optimizeCloudinaryThumbnail(url: string, width: number): string {
  const size = Math.max(64, Math.min(1200, Math.trunc(width)));
  if (!Number.isFinite(size)) return url;
  if (!/^https:\/\/res\.cloudinary\.com\/[a-z0-9_-]+\/image\/upload\/v\d+\/[^?#]+$/i.test(url)) return url;
  return url.replace("/image/upload/", `/image/upload/f_auto,q_auto,w_${size},c_limit/`);
}
