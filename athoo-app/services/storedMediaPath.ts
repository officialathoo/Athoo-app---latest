/** Normalize old relative object references before the authenticated API fetch. */
export function normalizeStoredMediaPath(value: string | null | undefined): string {
  const path = value?.trim() ?? "";
  if (path.startsWith("objects/")) return `/${path}`;
  if (path.startsWith("uploads/")) return `/objects/${path}`;
  return path;
}
