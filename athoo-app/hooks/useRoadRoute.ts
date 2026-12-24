import { useEffect, useRef, useState } from "react";
import { getDirections } from "@/services/maps";
import { UNAVAILABLE_ROAD_ROUTE, type DirectionsResult } from "@/services/roadDirections";

export function useRoadRoute(originLat?: number, originLng?: number, destinationLat?: number, destinationLng?: number) {
  // Coalesce GPS jitter while using the most recent exact position for road matching.
  const originKey = originLat == null || originLng == null ? null : `${originLat.toFixed(3)},${originLng.toFixed(3)}`;
  const originRef = useRef({ originLat, originLng });
  originRef.current = { originLat, originLng };
  const destinationKey = `${destinationLat},${destinationLng}`;
  const [resolved, setResolved] = useState<{ destinationKey: string; route: DirectionsResult } | null>(null);

  useEffect(() => {
    if (!originKey || destinationLat == null || destinationLng == null) {
      setResolved(null);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      const origin = originRef.current;
      if (origin.originLat == null || origin.originLng == null) return;
      void getDirections(origin.originLat, origin.originLng, destinationLat, destinationLng).then((route) => {
        if (active) setResolved({ destinationKey, route });
      });
    }, 350);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [originKey, destinationLat, destinationLng, destinationKey]);

  if (!originKey || resolved?.destinationKey !== destinationKey) {
    return UNAVAILABLE_ROAD_ROUTE;
  }
  return resolved.route;
}
