import AsyncStorage from "@react-native-async-storage/async-storage";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icon } from "@/components/ui/Icon";
import { useTheme } from "@/context/ThemeContext";
import { useLang } from "@/context/LanguageContext";
import { getFastForegroundLocation } from "@/services/location";
import { foregroundLocationMessage } from "@/services/fastForegroundFix";
import { openExternalMapSearch } from "@/services/externalMaps";
import { resolveLocationAddress, searchAddress, type PlaceSuggestion } from "@/services/maps";

import { createLatestOperation } from "@/services/operationGate";
import { coordinateLabel, parseCoordinateSearch } from "@/services/coordinateSearch";
import { validCoordinatePair, type ResolvedAddress } from "@/services/addressDetails";

const RECENTS_KEY = "athoo:recent-locations:v2";
const MAX_RECENTS = 6;

type Coordinate = { latitude: number; longitude: number };

export type LocationSelection = Coordinate & {
  address: string;
  primary?: string;
  secondary?: string;
  city?: string;
  area?: string;
  province?: string;
  countryCode?: string;
  postcode?: string;
  source: "search" | "current" | "saved" | "recent" | "map";
  accuracy?: number | null;
  confirmedAt?: string;
};

export type SavedLocationOption = {
  id: string;
  label: string;
  address: string;
  latitude?: number | null;
  longitude?: number | null;
  locationCity?: string | null;
  locationArea?: string | null;
  locationProvince?: string | null;
  locationCountryCode?: string | null;
  locationSource?: string | null;
  locationAccuracy?: number | null;
  locationConfirmedAt?: string | null;
};

type Props = {
  visible: boolean;
  onClose: () => void;
  onSelect: (location: LocationSelection) => void;
  onChooseOnMap?: () => void;
  bias?: Coordinate | null;
  savedLocations?: SavedLocationOption[];
  title?: string;
  placeholder?: string;
};

type RecentLocation = LocationSelection & { selectedAt: number };

async function readRecents(): Promise<RecentLocation[]> {
  try {
    const raw = await AsyncStorage.getItem(RECENTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RecentLocation[];
    return Array.isArray(parsed)
      ? parsed.filter((item) => validCoordinatePair(item.latitude, item.longitude) && typeof item.address === "string").slice(0, MAX_RECENTS)
      : [];
  } catch {
    return [];
  }
}

async function saveRecent(location: LocationSelection): Promise<void> {
  try {
    const existing = await readRecents();
    const key = `${location.latitude.toFixed(5)},${location.longitude.toFixed(5)}`;
    const next: RecentLocation[] = [
      { ...location, source: "recent" as const, selectedAt: Date.now() },
      ...existing.filter((item) => `${item.latitude.toFixed(5)},${item.longitude.toFixed(5)}` !== key),
    ].slice(0, MAX_RECENTS);
    await AsyncStorage.setItem(RECENTS_KEY, JSON.stringify(next));
  } catch {
    // Recent locations are convenience data only.
  }
}

export function LocationSearchPicker({
  visible,
  onClose,
  onSelect,
  onChooseOnMap,
  bias,
  savedLocations = [],
  title = "Choose service location",
  placeholder = "House, street, place or coordinates",
}: Props) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { translate: tr, textAlign, writingDirection } = useLang();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PlaceSuggestion[]>([]);
  const [recents, setRecents] = useState<RecentLocation[]>([]);
  const [searching, setSearching] = useState(false);
  const [locating, setLocating] = useState(false);
  const [gpsStatus, setGpsStatus] = useState("");
  const [message, setMessage] = useState("");
  const searchOperation = useRef(createLatestOperation()).current;
  const gpsOperation = useRef(createLatestOperation()).current;
  const selecting = useRef(false);
  const gpsBusy = useRef(false);
  const cancelPending = useCallback(() => {
    searchOperation.cancel();
    gpsOperation.cancel();
    gpsBusy.current = false;
    setSearching(false);
    setLocating(false);
    setGpsStatus("");
  }, [searchOperation, gpsOperation]);
  const close = useCallback(() => { selecting.current = true; cancelPending(); onClose(); }, [cancelPending, onClose]);
  const changeQuery = useCallback((value: string) => {
    searchOperation.cancel();
    gpsOperation.cancel(); gpsBusy.current = false; setLocating(false); setGpsStatus("");
    setResults([]);
    setQuery(value);
  }, [searchOperation, gpsOperation]);

  useEffect(() => {
    if (!visible) { cancelPending(); return; }
    selecting.current = false;
    setQuery("");
    setResults([]);
    setMessage("");
    let active = true;
    void readRecents().then((items) => { if (active) setRecents(items); });
    return () => { active = false; searchOperation.cancel(); gpsOperation.cancel(); gpsBusy.current = false; };
  }, [visible, cancelPending, searchOperation, gpsOperation]);

  useEffect(() => {
    if (!visible) return;
    const trimmed = query.replace(/\s+/g, " ").trim();
    if (trimmed.length < 3) {
      setSearching(false);
      setResults([]);
      setMessage("");
      return;
    }
    if (parseCoordinateSearch(trimmed).kind === "invalid") {
      setSearching(false); setResults([]);
      setMessage(tr("Invalid coordinates. Enter latitude and longitude, e.g. 33.6844, 73.0479."));
      return;
    }
    const operation = searchOperation.begin();
    setResults([]);
    setSearching(true);
    setMessage("");
    const timer = setTimeout(() => {
      void searchAddress(trimmed, bias, 12, operation.signal)
        .then((items) => {
          if (!operation.isCurrent()) return;
          setResults(items);
          setMessage(items.length ? "" : tr("No matching location. Try the house and street with the area or city, a landmark, or paste coordinates."));
        })
        .catch(() => {
          if (!operation.isCurrent()) return;
          setResults([]);
          setMessage(tr("Location search is temporarily unavailable. Check your connection and try again."));
        })
        .finally(() => {
          if (operation.isCurrent()) setSearching(false);
        });
    }, 350);
    return () => { clearTimeout(timer); operation.cancel(); };
  }, [bias, query, tr, visible, searchOperation]);

  const savedOptions = useMemo(
    () => savedLocations.filter((item) => validCoordinatePair(item.latitude, item.longitude)).slice(0, 8),
    [savedLocations],
  );

  const commit = useCallback((selection: LocationSelection) => {
    if (selecting.current) return;
    selecting.current = true;
    cancelPending();
    const confirmedSelection = { ...selection, confirmedAt: new Date().toISOString() };
    void saveRecent(confirmedSelection);
    onSelect(confirmedSelection);
    onClose();
  }, [onClose, onSelect, cancelPending]);

  const useCurrentLocation = useCallback(async () => {
    if (gpsBusy.current || selecting.current) return;
    gpsBusy.current = true;
    const operation = gpsOperation.begin();
    setLocating(true);
    setGpsStatus(tr("Getting GPS position…"));
    setMessage("");
    try {
      const result = await getFastForegroundLocation({
        timeoutMs: 7_000,
        maxCacheAgeMs: 2 * 60 * 1000,
        requiredAccuracy: 60,
        freshAccuracy: "high",
        fastAcquisition: true,
        signal: operation.signal,
        preferFresh: true,
        requireFresh: true,
        rationaleTitle: tr("Location permission"),
        rationaleBody: tr("Athoo uses your location so providers can find the correct service address."),
      });
      if (!operation.isCurrent()) return;
      if (!result.location) {
        setMessage(tr(foregroundLocationMessage(result.permission, result.stale)));
        return;
      }
      setGpsStatus(tr("GPS pin found. Looking up the address…"));
      const pin = result.location;
      const fallback: ResolvedAddress = { label: coordinateLabel(pin.latitude, pin.longitude), hasStreetDetail: false };
      const details = await resolveLocationAddress(pin.latitude, pin.longitude, operation.signal, true, true, partial => {
        if (operation.isCurrent()) setGpsStatus(partial.label);
      }).catch(() => fallback);
      if (!operation.isCurrent()) return;
      const { city, area } = details;
      // Keep a valid GPS pin even when reverse geocoding is incomplete.
      // Booking forms still verify city/area and ask for missing address details.
      commit({
        latitude: result.location.latitude,
        longitude: result.location.longitude,
        address: details.label,
        primary: details.label,
        city,
        area,
        province: details.province,
        countryCode: details.countryCode,
        postcode: details.postcode,
        source: "current",
        accuracy: result.location.accuracy,
      });
    } catch {
      if (operation.isCurrent()) setMessage(tr("Location is temporarily unavailable. Retry or choose an address manually."));
    } finally {
      if (operation.isCurrent()) { gpsBusy.current = false; setLocating(false); setGpsStatus(""); operation.cancel(); }
    }
  }, [commit, gpsOperation, tr]);

  const renderSearchResult = ({ item }: { item: PlaceSuggestion }) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.primary}. ${item.secondary || item.label}`}
      onPress={() => commit({
        latitude: item.lat,
        longitude: item.lng,
        address: item.label,
        primary: item.primary,
        secondary: item.secondary,
        city: item.city,
        area: item.area,
        province: item.province,
        countryCode: item.countryCode,
        postcode: item.postcode,
        source: item.source === "coordinates" ? "map" : "search",
      })}
      style={({ pressed }) => [
        styles.resultRow,
        { borderBottomColor: theme.colors.border, backgroundColor: pressed ? theme.colors.surfaceAlt : theme.colors.surface },
      ]}
    >
      <View style={[styles.resultIcon, { backgroundColor: theme.colors.infoSoft }]}> 
        <Icon name="map-pin" size={18} color={theme.colors.primary} />
      </View>
      <View style={styles.resultText}>
        <Text numberOfLines={2} style={[styles.primaryText, { color: theme.colors.text, textAlign, writingDirection }]}>{item.primary}</Text>
        <Text numberOfLines={3} style={[styles.secondaryText, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>{item.secondary || item.label}</Text>
        {item.distanceKm != null ? (
          <Text style={[styles.distanceText, { color: theme.colors.primary, textAlign, writingDirection }]}>{item.distanceKm.toFixed(1)} km {tr("away")}</Text>
        ) : null}
      </View>
      <Icon name="chevron-right" size={18} color={theme.colors.textMuted} />
    </Pressable>
  );

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={close}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={[styles.screen, { backgroundColor: theme.colors.background, paddingTop: Math.max(insets.top, 12) }]}
      >
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}> 
          <Pressable accessibilityRole="button" accessibilityLabel={tr("Close")} onPress={close} style={styles.headerButton}>
            <Icon name="arrow-left" size={22} color={theme.colors.text} />
          </Pressable>
          <Text style={[styles.title, { color: theme.colors.text, textAlign, writingDirection }]}>{tr(title)}</Text>
          <View style={styles.headerButton} />
        </View>

        <View style={[styles.searchBox, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}> 
          <Icon name="search" size={19} color={theme.colors.textMuted} />
          <TextInput
            autoFocus
            value={query}
            onChangeText={changeQuery}
            placeholder={tr(placeholder)}
            placeholderTextColor={theme.colors.textMuted}
            selectionColor={theme.colors.primary}
            returnKeyType="search"
            maxLength={160}
            autoCorrect={false}
            style={[styles.input, { color: theme.colors.text, textAlign, writingDirection }]}
          />
          {searching ? <ActivityIndicator size="small" color={theme.colors.primary} /> : query ? (
            <Pressable accessibilityRole="button" accessibilityLabel={tr("Clear search")} onPress={() => changeQuery("")} style={styles.clearButton}>
              <Icon name="x" size={17} color={theme.colors.textSecondary} />
            </Pressable>
          ) : null}
        </View>

        <View style={styles.quickActions}>
          <Pressable
            accessibilityRole="button"
            disabled={locating}
            onPress={() => void useCurrentLocation()}
            style={[styles.quickButton, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
          >
            {locating ? <ActivityIndicator color={theme.colors.primary} /> : <Icon name="crosshair" size={19} color={theme.colors.primary} />}
            <Text style={[styles.quickButtonText, { color: theme.colors.text }]}>{tr("Use current location")}</Text>
          </Pressable>
          {onChooseOnMap ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => { close(); onChooseOnMap(); }}
              style={[styles.quickButton, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            >
              <Icon name="map" size={19} color={theme.colors.primary} />
              <Text style={[styles.quickButtonText, { color: theme.colors.text }]}>{tr("Choose on map")}</Text>
            </Pressable>
          ) : null}
        </View>

        {locating && gpsStatus ? (
          <View style={[styles.messageBox, { backgroundColor: theme.colors.infoSoft }]}><Text style={[styles.messageText, { color: theme.colors.text, textAlign, writingDirection }]}>{gpsStatus}</Text></View>
        ) : null}
        {message ? (
          <View style={[styles.messageBox, { backgroundColor: theme.colors.surfaceAlt }]}> 
            <Text style={[styles.messageText, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>{message}</Text>
          </View>
        ) : null}

        {query.trim().length >= 3 ? (
          <FlatList
            data={results}
            keyExtractor={(item) => item.placeId}
            renderItem={renderSearchResult}
            ListFooterComponent={!searching ? (
              <Pressable accessibilityRole="button" style={{ padding: 16, alignItems: "center" }} onPress={async () => {
                if (!await openExternalMapSearch(query.trim())) setMessage(tr("Could not open Google Maps. Try again."));
              }}>
                <Text style={{ color: theme.colors.primary, fontWeight: "700" }}>{tr("Search in Google Maps")}</Text>
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12, marginTop: 4 }}>{tr("Confirm your service location back in Athoo.")}</Text>
              </Pressable>
            ) : null}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.listContent}
          />
        ) : (
          <FlatList
            data={[
              ...savedOptions.map((item) => ({ kind: "saved" as const, item })),
              ...recents.map((item) => ({ kind: "recent" as const, item })),
            ]}
            keyExtractor={(entry, index) => {
              const itemId = "id" in entry.item ? entry.item.id : `${entry.item.latitude}:${entry.item.longitude}`;
              return `${entry.kind}:${itemId}:${index}`;
            }}
            keyboardShouldPersistTaps="handled"
            ListHeaderComponent={savedOptions.length || recents.length ? (
              <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>{tr("Saved and recent places")}</Text>
            ) : (
              <View style={styles.emptyPrompt}>
                <Icon name="map-pin" size={32} color={theme.colors.primary} />
                <Text style={[styles.emptyTitle, { color: theme.colors.text, textAlign, writingDirection }]}>{tr("Search anywhere in Pakistan")}</Text>
                <Text style={[styles.emptyText, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>{tr("Search a house, street, shop, landmark, area or city. Or paste latitude, longitude (e.g. 33.6844, 73.0479).")}</Text>
              </View>
            )}
            renderItem={({ item: entry }) => {
              const isSaved = entry.kind === "saved";
              const source = entry.item;
              const latitude = Number(source.latitude);
              const longitude = Number(source.longitude);
              const label = "label" in source ? source.label : tr("Recent location");
              const address = source.address;
              const savedSource = isSaved ? source as SavedLocationOption : null;
              const recentSource = isSaved ? null : source as RecentLocation;
              return (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => commit({
                    latitude,
                    longitude,
                    address,
                    primary: label,
                    city: savedSource?.locationCity || recentSource?.city || undefined,
                    area: savedSource?.locationArea || recentSource?.area || undefined,
                    province: savedSource?.locationProvince || recentSource?.province || undefined,
                    countryCode: savedSource?.locationCountryCode || recentSource?.countryCode || undefined,
                    source: isSaved ? "saved" : "recent",
                    accuracy: savedSource?.locationAccuracy ?? recentSource?.accuracy ?? undefined,
                    confirmedAt: savedSource?.locationConfirmedAt || recentSource?.confirmedAt || undefined,
                  })}
                  style={({ pressed }) => [styles.resultRow, { borderBottomColor: theme.colors.border, backgroundColor: pressed ? theme.colors.surfaceAlt : theme.colors.surface }]}
                >
                  <View style={[styles.resultIcon, { backgroundColor: theme.colors.infoSoft }]}> 
                    <Icon name={isSaved ? "home" : "clock"} size={18} color={theme.colors.primary} />
                  </View>
                  <View style={styles.resultText}>
                    <Text numberOfLines={1} style={[styles.primaryText, { color: theme.colors.text, textAlign, writingDirection }]}>{label}</Text>
                    <Text numberOfLines={2} style={[styles.secondaryText, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>{address}</Text>
                  </View>
                  <Icon name="chevron-right" size={18} color={theme.colors.textMuted} />
                </Pressable>
              );
            }}
            contentContainerStyle={styles.listContent}
          />
        )}
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { height: 58, flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12 },
  headerButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  title: { flex: 1, fontSize: 18, fontWeight: "800", textAlign: "center" },
  searchBox: { marginHorizontal: 16, marginTop: 14, minHeight: 52, borderWidth: 1, borderRadius: 14, flexDirection: "row", alignItems: "center", paddingHorizontal: 14, gap: 10 },
  input: { flex: 1, minHeight: 50, fontSize: 16 },
  clearButton: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  quickActions: { flexDirection: "row", gap: 10, paddingHorizontal: 16, paddingTop: 12 },
  quickButton: { flex: 1, minHeight: 52, borderWidth: 1, borderRadius: 13, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 8, paddingHorizontal: 10 },
  quickButtonText: { fontSize: 13, fontWeight: "700" },
  messageBox: { marginHorizontal: 16, marginTop: 12, borderRadius: 12, padding: 12 },
  messageText: { fontSize: 13, lineHeight: 19 },
  listContent: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 40 },
  sectionTitle: { fontSize: 13, fontWeight: "800", marginBottom: 8, textTransform: "uppercase", letterSpacing: 0.4 },
  resultRow: { minHeight: 72, flexDirection: "row", alignItems: "center", gap: 12, borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 10, paddingHorizontal: 4 },
  resultIcon: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  resultText: { flex: 1 },
  primaryText: { fontSize: 15, lineHeight: 20, fontWeight: "800" },
  secondaryText: { marginTop: 2, fontSize: 12, lineHeight: 17 },
  distanceText: { marginTop: 3, fontSize: 11, fontWeight: "700" },
  emptyPrompt: { paddingTop: 56, alignItems: "center", paddingHorizontal: 28 },
  emptyTitle: { marginTop: 14, fontSize: 18, fontWeight: "800" },
  emptyText: { marginTop: 7, fontSize: 14, lineHeight: 21 },
});
