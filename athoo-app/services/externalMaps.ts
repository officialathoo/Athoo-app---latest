import { Linking } from "react-native";
import { googleMapsUrl, type MapCoordinate } from "./googleMapsUrl";

export interface ExternalMapLocation extends MapCoordinate {
  label?: string;
}

async function openGoogleMaps(url: string | null): Promise<boolean> {
  if (!url) return false;
  try {
    // HTTPS universal links open Google Maps or the browser. A canOpenURL
    // preflight can falsely fail on Android without package-visibility entries.
    await Linking.openURL(url);
    return true;
  } catch {
    return false;
  }
}

export function openExternalMap(location: ExternalMapLocation): Promise<boolean> {
  return openGoogleMaps(googleMapsUrl("search", location));
}

export function openExternalMapSearch(query: string): Promise<boolean> {
  return openGoogleMaps(googleMapsUrl("search", query));
}

export function openExternalDirections(destination: MapCoordinate | string): Promise<boolean> {
  return openGoogleMaps(googleMapsUrl("directions", destination));
}
