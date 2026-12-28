// Only images from cards which have entered the viewport should start loading.
// Keep a bounded history so scrolling back does not unnecessarily restart them.
export function rememberVisibleImages(previous: ReadonlySet<string>, ids: readonly string[], max = 512): ReadonlySet<string> {
  const retained = ids.filter(Boolean).slice(-max);
  if (retained.every(id => previous.has(id))) return previous;
  const next = new Set(previous);
  for (const id of retained) next.add(id);
  const protectedIds = new Set(retained);
  for (const id of next) {
    if (next.size <= max) break;
    if (!protectedIds.has(id)) next.delete(id);
  }
  return next;
}
