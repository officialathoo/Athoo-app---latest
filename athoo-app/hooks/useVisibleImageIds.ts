import { useRef, useState } from "react";
import type { ViewToken } from "react-native";
import { rememberVisibleImages } from "@/utils/visibleImageIds";

export function useVisibleImageIds() {
  const [visibleImageIds, setVisibleImageIds] = useState<ReadonlySet<string>>(() => new Set());
  // FlatList requires these identities to be stable for its entire lifetime.
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 10 }).current;
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ViewToken[]; changed: ViewToken[] }) => {
    const ids = viewableItems.flatMap(({ item, isViewable }) => isViewable && typeof item?.id === "string" ? [item.id] : []);
    if (ids.length) setVisibleImageIds(previous => rememberVisibleImages(previous, ids));
  }).current;
  return { visibleImageIds, viewabilityConfig, onViewableItemsChanged };
}
