import { ScreenListSkeleton } from "@/components/design";
import { LocationSearchPicker, type LocationSelection } from "@/components/maps/LocationSearchPicker";
import { OpenStreetMapPreview } from "@/components/maps/OpenStreetMapPreview";
import { AnimatedCard } from "@/components/ui/AnimatedCard";
import { Icon } from "@/components/ui/Icon";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import type { AthooTheme } from "@/design/theme";
import { redesign } from "@/design/redesign";
import { useToast } from "@/context/ToastContext";
import { apiErrorToMessage } from "@/lib/apiError";
import { api } from "@/services/api";
import { hasUsableStreetDetail, validCoordinatePair } from "@/services/addressDetails";
import { createLatestOperation, createOperationGate } from "@/services/operationGate";
import { resolveLocationAddress } from "@/services/maps";
import { router, useFocusEffect } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

type SavedAddress = {
  id: string;
  userId: string;
  label: string;
  address: string;
  icon: string;
  isDefault: boolean;
  latitude?: number | null;
  longitude?: number | null;
  locationCity?: string | null;
  locationArea?: string | null;
  locationProvince?: string | null;
  locationCountryCode?: string | null;
  locationSource?: string | null;
  locationAccuracy?: number | null;
  locationConfirmedAt?: string | null;
  createdAt: string;
};

const ADDRESSES_BACKGROUND_REFRESH_MS = 60_000;

export default function AddressesScreen() {
  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === "web" ? 67 : insets.top;
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { translate: tr, textAlign, writingDirection } = useLang();
  const { showError, showSuccess } = useToast();
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const [addresses, setAddresses] = useState<SavedAddress[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const requestInFlightRef = useRef(false);
  const loadedRef = useRef(false);
  const lastLoadedAtRef = useRef(0);
  const [adding, setAdding] = useState(false);
  const [activeMutation, setActiveMutation] = useState<string | null>(null);
  const mutationGate = useRef(createOperationGate()).current;
  const mutationActive = useRef(false);
  const mutationVersion = useRef(0);
  const saving = activeMutation === "save";
  const busy = activeMutation !== null;
  const beginMutation = (key: string) => {
    // Prevent same-frame duplicate taps and conflicting updates.
    if (!loadedRef.current && requestInFlightRef.current) return;
    const release = mutationGate.acquire();
    if (!release) return;
    mutationActive.current = true;
    mutationVersion.current++;
    lastLoadedAtRef.current = 0;
    setActiveMutation(key);
    return () => {
      mutationActive.current = false;
      setActiveMutation(null);
      release();
    };
  };
  const [resolving, setResolving] = useState(false);
  const addressOperation = useRef(createLatestOperation()).current;
  useEffect(() => () => addressOperation.cancel(), [addressOperation]);
  const [pickerVisible, setPickerVisible] = useState(false);

  const [newLabel, setNewLabel] = useState("");
  const [newAddress, setNewAddress] = useState("");
  const [newLatitude, setNewLatitude] = useState<number | undefined>(undefined);
  const [newLongitude, setNewLongitude] = useState<number | undefined>(undefined);
  const [newLocationMeta, setNewLocationMeta] = useState<{
    city: string;
    area: string;
    province?: string;
    countryCode: string;
    source: string;
    accuracy?: number | null;
    confirmedAt: string;
  } | null>(null);

  const load = useCallback(async (
    mode: "initial" | "refresh" | "background" = "initial"
  ) => {
    if (requestInFlightRef.current) return;
    if (mutationActive.current) return;
    const version = mutationVersion.current;

    requestInFlightRef.current = true;
    if (mode === "initial" && !loadedRef.current) {
      setLoading(true);
    } else if (mode === "refresh") {
      setLoading(true);
    }

    if (mode !== "background") {
      setLoadError("");
    }

    try {
      const res = await api.getAddresses();
      if (version !== mutationVersion.current) return;
      setAddresses(res.addresses || []);
      setLoadError("");
      loadedRef.current = true;
      lastLoadedAtRef.current = Date.now();
    } catch (error) {
      if (mode !== "background" && version === mutationVersion.current) {
        setLoadError(
          apiErrorToMessage(
            error,
            tr("We could not load your saved addresses. Please try again.")
          )
        );
      }
    } finally {
      requestInFlightRef.current = false;
      setLoading(false);
    }
  }, [tr]);

  useFocusEffect(useCallback(() => {
    if (!loadedRef.current) {
      void load("initial");
      return;
    }

    if (
      Date.now() - lastLoadedAtRef.current >=
      ADDRESSES_BACKGROUND_REFRESH_MS
    ) {
      void load("background");
    }
  }, [load]));

  const savedOptions = useMemo(
    () => addresses.map((address) => ({
      id: address.id,
      label: address.label,
      address: address.address,
      latitude: address.latitude,
      longitude: address.longitude,
      locationCity: address.locationCity,
      locationArea: address.locationArea,
      locationProvince: address.locationProvince,
      locationCountryCode: address.locationCountryCode,
      locationSource: address.locationSource,
      locationAccuracy: address.locationAccuracy,
      locationConfirmedAt: address.locationConfirmedAt,
    })),
    [addresses],
  );

  const applySelection = useCallback((selection: LocationSelection) => {
    addressOperation.cancel();
    setResolving(false);
    setNewAddress(selection.address);
    setNewLatitude(selection.latitude);
    setNewLongitude(selection.longitude);
    setNewLocationMeta(selection.city?.trim() && selection.area?.trim() && selection.countryCode?.trim() ? {
      city: selection.city.trim(),
      area: selection.area.trim(),
      province: selection.province?.trim() || undefined,
      countryCode: selection.countryCode?.trim().toUpperCase() || "",
      source: selection.source,
      accuracy: selection.accuracy ?? null,
      confirmedAt: selection.confirmedAt || new Date().toISOString(),
    } : null);
    if (!newLabel.trim()) {
      setNewLabel((selection.source === "current" ? tr("Current Location") : selection.primary || tr("Saved Place")).slice(0, 40));
    }
  }, [newLabel, tr, addressOperation]);

  const movePin = useCallback(async (latitude: number, longitude: number) => {
    const operation = addressOperation.begin();
    setNewLatitude(latitude);
    setNewLongitude(longitude);
    setNewLocationMeta(null);
    setNewAddress("");
    setResolving(true);
    try {
      const details = await resolveLocationAddress(latitude, longitude, operation.signal);
      if (!operation.isCurrent()) return;
      setNewAddress(details.label);
      setNewLocationMeta(details.city && details.area && details.countryCode ? {
        city: details.city, area: details.area, province: details.province, countryCode: details.countryCode,
        source: "pin", confirmedAt: new Date().toISOString(),
      } : null);
    } catch {
      if (operation.isCurrent()) setNewAddress(`${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);
    } finally {
      if (operation.isCurrent()) { setResolving(false); operation.cancel(); }
    }
  }, [addressOperation]);

  const resetForm = useCallback(() => {
    addressOperation.cancel();
    setResolving(false);
    setNewLabel("");
    setNewAddress("");
    setNewLatitude(undefined);
    setNewLongitude(undefined);
    setNewLocationMeta(null);
    setAdding(false);
  }, [addressOperation]);

  const handleAdd = async () => {
    if (resolving || mutationActive.current) return;
    if (!newLabel.trim()) {
      showError(tr("Add a label"), tr("Enter a short label such as Home, Office, or Shop."));
      return;
    }
    if (!newAddress.trim() || newLatitude == null || newLongitude == null || !validCoordinatePair(newLatitude, newLongitude)) {
      showError(tr("Choose a location"), tr("Search for the address, use your current location, or place the pin on the map."));
      return;
    }
    if (!newLocationMeta) {
      showError(tr("Confirm city and area"), tr("Athoo could not verify the city and area for this address. Search the exact location or move the pin again."));
      return;
    }
    const release = beginMutation("save");
    if (!release) return;
    try {
      const res = await api.addAddress({
        label: newLabel.trim(),
        address: newAddress.trim(),
        icon: "map-pin",
        latitude: newLatitude,
        longitude: newLongitude,
        locationCity: newLocationMeta.city,
        locationArea: newLocationMeta.area,
        locationProvince: newLocationMeta.province,
        locationCountryCode: newLocationMeta.countryCode,
        locationSource: newLocationMeta.source,
        locationAccuracy: newLocationMeta.accuracy,
        locationConfirmedAt: newLocationMeta.confirmedAt,
      });
      setAddresses((previous) => [...previous.filter((item) => item.id !== res.address.id), res.address]);
      setLoadError("");
      if (!loadedRef.current) { loadedRef.current = true; lastLoadedAtRef.current = 0; }
      resetForm();
      showSuccess(tr("Saved"), tr("Address added successfully."));
    } catch (error) {
      showError(tr("Could not save"), apiErrorToMessage(error, tr("We could not save this address. Please try again.")));
    } finally {
      release();
    }
  };

  const confirmDelete = async () => {
    const id = pendingDeleteId;
    if (!id) return;
    const release = beginMutation(`delete:${id}`);
    if (!release) return;
    setPendingDeleteId(null);
    try {
      const res = await api.deleteAddress(id);
      setAddresses(res.addresses || []);
      setLoadError("");
      showSuccess(tr("Removed"), tr("Address deleted."));
    } catch (error) {
      showError(tr("Could not delete"), apiErrorToMessage(error, tr("We could not delete this address.")));
    } finally {
      release();
    }
  };

  const handleSetDefault = async (id: string) => {
    const release = beginMutation(`default:${id}`);
    if (!release) return;
    try {
      const res = await api.setDefaultAddress(id);
      setAddresses(res.addresses || []);
      setLoadError("");
      showSuccess(tr("Default updated"), tr("This address will be selected first for new bookings."));
    } catch (error) {
      showError(tr("Could not update"), apiErrorToMessage(error, tr("We could not update the default address.")));
    } finally {
      release();
    }
  };

  const selectedCoordinate = newLatitude != null && newLongitude != null && validCoordinatePair(newLatitude, newLongitude)
    ? { latitude: newLatitude, longitude: newLongitude }
    : null;

  return (
    <View style={[styles.container, { paddingTop: topPad, backgroundColor: theme.colors.background }]}> 
      <LocationSearchPicker
        visible={pickerVisible}
        onClose={() => setPickerVisible(false)}
        onSelect={applySelection}
        savedLocations={savedOptions}
        bias={selectedCoordinate}
        title="Choose address"
        onChooseOnMap={() => {
          if (selectedCoordinate) return;
          const defaultAddress = addresses.find((address) => address.isDefault && validCoordinatePair(address.latitude, address.longitude));
          if (defaultAddress?.latitude != null && defaultAddress.longitude != null) {
            setNewLatitude(Number(defaultAddress.latitude));
            setNewLongitude(Number(defaultAddress.longitude));
            setNewAddress(defaultAddress.address);
            setNewLocationMeta(defaultAddress.locationCity && defaultAddress.locationArea ? {
              city: defaultAddress.locationCity,
              area: defaultAddress.locationArea,
              province: defaultAddress.locationProvince || undefined,
              countryCode: defaultAddress.locationCountryCode || "PK",
              source: "saved",
              accuracy: defaultAddress.locationAccuracy ?? null,
              confirmedAt: new Date().toISOString(),
            } : null);
            return;
          }
          const pakistanCenter = { latitude: 30.3753, longitude: 69.3451 };
          setNewLatitude(pakistanCenter.latitude);
          setNewLongitude(pakistanCenter.longitude);
          setNewAddress(tr("Move the pin to your exact service address"));
        }}
      />

      <View style={[styles.header, { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border }]}> 
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={tr("Back")}
          style={[styles.headerButton, { backgroundColor: theme.colors.surfaceAlt }]}
          onPress={() => router.back()}
        >
          <Icon name="arrow-left" size={20} color={theme.colors.text} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: theme.colors.text, textAlign, writingDirection }]}>{tr("My Addresses")}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={adding ? tr("Close address form") : tr("Add address")}
          style={[styles.headerButton, { backgroundColor: theme.colors.infoSoft }]}
          disabled={busy}
          onPress={() => { if (!mutationActive.current) adding ? resetForm() : setAdding(true); }}
        >
          <Icon name={adding ? "x" : "plus"} size={18} color={theme.colors.primary} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 60 }]} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
        {adding ? (
          <AnimatedCard>
            <View style={[styles.addForm, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}> 
              <Text style={[styles.formTitle, { color: theme.colors.text, textAlign, writingDirection }]}>{tr("Add New Address")}</Text>
              <TextInput
                style={[styles.input, { backgroundColor: theme.colors.surfaceAlt, borderColor: theme.colors.border, color: theme.colors.text, textAlign, writingDirection }]}
                value={newLabel}
                onChangeText={setNewLabel}
                editable={!busy}
                placeholder={tr("Label (e.g. Home, Office)")}
                placeholderTextColor={theme.colors.textMuted}
                maxLength={40}
              />

              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => { if (!mutationActive.current) setPickerVisible(true); }}
                style={[styles.locationSearch, { backgroundColor: theme.colors.surfaceAlt, borderColor: theme.colors.border }]}
              >
                <Icon name="search" size={18} color={theme.colors.primary} />
                <View style={styles.locationSearchText}>
                  <Text numberOfLines={3} style={[styles.locationPrimary, { color: newAddress ? theme.colors.text : theme.colors.textMuted, textAlign, writingDirection }]}>
                    {newAddress || tr("Search street, area, landmark or city")}
                  </Text>
                  <Text style={[styles.locationSecondary, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>
                    {tr("GPS, saved places and map pin are available")}
                  </Text>
                </View>
                <Icon name="chevron-right" size={18} color={theme.colors.textMuted} />
              </Pressable>

              {selectedCoordinate ? (
                <View style={[styles.mapPreview, { borderColor: theme.colors.border }]}> 
                  <OpenStreetMapPreview
                    latitude={selectedCoordinate.latitude}
                    longitude={selectedCoordinate.longitude}
                    height={210}
                    markers={[{ id: "saved-address", ...selectedCoordinate, kind: "selected" }]}
                    interactive={!busy}
                    onCoordinateChange={(latitude, longitude) => { if (!mutationActive.current) void movePin(latitude, longitude); }}
                  />
                </View>
              ) : null}

              {resolving ? (
                <View style={styles.resolvingRow}>
                  <ActivityIndicator size="small" color={theme.colors.primary} />
                  <Text style={[styles.resolvingText, { color: theme.colors.textSecondary }]}>{tr("Updating the address for this pin...")}</Text>
                </View>
              ) : null}

              {selectedCoordinate ? (
                <TextInput
                  style={[styles.input, styles.addressDetailsInput, { backgroundColor: theme.colors.surfaceAlt, borderColor: theme.colors.border, color: theme.colors.text, textAlign, writingDirection }]}
                  value={newAddress}
                  onChangeText={setNewAddress}
                  editable={!resolving && !busy}
                  maxLength={300}
                  placeholder={tr("Add house, flat, floor or nearby landmark")}
                  placeholderTextColor={theme.colors.textMuted}
                  multiline
                />
              ) : null}

              {selectedCoordinate && !resolving && !hasUsableStreetDetail(newAddress) ? (
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12, lineHeight: 18, textAlign, writingDirection }}>{tr("Add the house number, street or nearby landmark if the map could not identify it.")}</Text>
              ) : null}

              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: busy || resolving || loading, busy: saving }}
                style={[styles.saveBtn, { backgroundColor: theme.colors.primary }, (busy || resolving || loading) && styles.disabled]}
                onPress={() => void handleAdd()}
                disabled={busy || resolving || loading}
              >
                {saving ? <ActivityIndicator color={theme.colors.white} /> : <Text style={styles.saveBtnText}>{tr("Save Address")}</Text>}
              </Pressable>
            </View>
          </AnimatedCard>
        ) : null}

        {loadError ? (
          <View style={[styles.errorState, { backgroundColor: theme.colors.dangerSoft, borderColor: theme.colors.danger }]}> 
            <Text style={[styles.errorText, { color: theme.colors.danger, textAlign, writingDirection }]}>{loadError}</Text>
            <Pressable accessibilityRole="button" disabled={busy} style={styles.retryButton} onPress={() => void load("refresh")}>
              <Text style={[styles.retryText, { color: theme.colors.danger }]}>{tr("Retry")}</Text>
            </Pressable>
          </View>
        ) : null}

        {loading && !loadedRef.current ? (
          <ScreenListSkeleton label={tr("Loading saved addresses…")} />
        ) : loadedRef.current && addresses.length === 0 && !adding && !loadError ? (
          <View style={styles.emptyState}>
            <Icon name="map-pin" size={40} color={theme.colors.textMuted} />
            <Text style={[styles.emptyTitle, { color: theme.colors.text, textAlign, writingDirection }]}>{tr("No Saved Addresses")}</Text>
            <Text style={[styles.emptyText, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>{tr("Add your home, office, or another frequent location for faster bookings.")}</Text>
            <Pressable accessibilityRole="button" style={[styles.addFirstBtn, { backgroundColor: theme.colors.primary }]} onPress={() => setAdding(true)}>
              <Icon name="plus" size={16} color={theme.colors.white} />
              <Text style={styles.addFirstText}>{tr("Add Address")}</Text>
            </Pressable>
          </View>
        ) : (
          addresses.map((address, index) => (
            <AnimatedCard key={address.id} delay={index * 60}>
              <View style={[styles.addressCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}> 
                <View style={[styles.addressIcon, { backgroundColor: address.isDefault ? theme.colors.infoSoft : theme.colors.surfaceAlt }]}> 
                  <Icon name={address.icon as any} size={18} color={address.isDefault ? theme.colors.primary : theme.colors.textSecondary} />
                </View>
                <View style={styles.addressInfo}>
                  <View style={styles.labelRow}>
                    <Text style={[styles.addressLabel, { color: theme.colors.text, textAlign, writingDirection }]}>{address.label}</Text>
                    {address.isDefault ? (
                      <View style={[styles.defaultBadge, { backgroundColor: theme.colors.infoSoft }]}> 
                        <Text style={[styles.defaultText, { color: theme.colors.primary }]}>{tr("Default")}</Text>
                      </View>
                    ) : null}
                  </View>
                  <Text style={[styles.addressText, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>{address.address}</Text>
                  <View style={styles.actionsRow}>
                    {!address.isDefault ? (
                      <Pressable accessibilityRole="button" disabled={busy} accessibilityState={{ disabled: busy, busy: activeMutation === `default:${address.id}` }} onPress={() => void handleSetDefault(address.id)} style={[styles.actionBtn, busy && styles.disabled]}>
                        {activeMutation === `default:${address.id}` ? <ActivityIndicator size="small" color={theme.colors.primary} /> : <Icon name="check-circle" size={14} color={theme.colors.primary} />}
                        <Text style={[styles.actionBtnText, { color: theme.colors.primary }]}>{tr("Set Default")}</Text>
                      </Pressable>
                    ) : null}
                    <Pressable accessibilityRole="button" disabled={busy} accessibilityState={{ disabled: busy, busy: activeMutation === `delete:${address.id}` }} onPress={() => { if (!mutationActive.current) setPendingDeleteId(address.id); }} style={[styles.actionBtn, busy && styles.disabled]}>
                      {activeMutation === `delete:${address.id}` ? <ActivityIndicator size="small" color={theme.colors.danger} /> : <Icon name="trash-2" size={14} color={theme.colors.danger} />}
                      <Text style={[styles.actionBtnText, { color: theme.colors.danger }]}>{tr("Delete")}</Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            </AnimatedCard>
          ))
        )}
      </ScrollView>

      {pendingDeleteId ? (
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: theme.colors.surface }]}> 
            <Text style={[styles.modalTitle, { color: theme.colors.text, textAlign, writingDirection }]}>{tr("Delete address?")}</Text>
            <Text style={[styles.modalBody, { color: theme.colors.textSecondary, textAlign, writingDirection }]}>{tr("This address will be permanently removed from your saved list.")}</Text>
            <View style={styles.modalRow}>
              <Pressable onPress={() => setPendingDeleteId(null)} style={[styles.modalBtn, { borderColor: theme.colors.border, borderWidth: 1 }]}>
                <Text style={[styles.modalBtnText, { color: theme.colors.textSecondary }]}>{tr("Cancel")}</Text>
              </Pressable>
              <Pressable disabled={busy} onPress={() => void confirmDelete()} style={[styles.modalBtn, { backgroundColor: theme.colors.danger }]}>
                <Text style={styles.modalBtnDangerText}>{tr("Delete")}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const createStyles = (theme: AthooTheme) => StyleSheet.create({
  container: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: redesign.layout.horizontalPadding, paddingTop: 14, paddingBottom: 14, borderBottomWidth: redesign.visual.cardBorderWidth, ...theme.shadows.sm },
  headerButton: { width: redesign.control.iconButtonSize, height: redesign.control.iconButtonSize, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center", borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border },
  headerTitle: { flex: 1, ...theme.typography.h2, letterSpacing: -0.25 },
  content: { padding: redesign.layout.horizontalPadding, gap: 12 },
  addForm: { borderRadius: theme.radius.xl, borderWidth: redesign.visual.cardBorderWidth, padding: 16, gap: 12, ...theme.shadows.sm },
  formTitle: { ...theme.typography.h3 },
  input: { minHeight: redesign.control.standardHeight, borderRadius: theme.radius.md, paddingHorizontal: 13, paddingVertical: 11, ...theme.typography.body, borderWidth: redesign.visual.inputBorderWidth },
  addressDetailsInput: { minHeight: 82, textAlignVertical: "top" },
  locationSearch: { minHeight: redesign.control.largeHeight, borderRadius: theme.radius.lg, borderWidth: redesign.visual.inputBorderWidth, paddingHorizontal: 13, flexDirection: "row", alignItems: "center", gap: 10 },
  locationSearchText: { flex: 1 },
  locationPrimary: { ...theme.typography.label },
  locationSecondary: { marginTop: 3, ...theme.typography.caption },
  mapPreview: { borderRadius: theme.radius.lg, borderWidth: redesign.visual.cardBorderWidth, overflow: "hidden", ...theme.shadows.sm },
  resolvingRow: { minHeight: 32, flexDirection: "row", alignItems: "center", gap: 8 },
  resolvingText: { ...theme.typography.caption },
  saveBtn: { minHeight: redesign.control.standardHeight, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center", ...theme.shadows.sm },
  disabled: { opacity: redesign.visual.disabledOpacity },
  saveBtnText: { color: theme.colors.white, ...theme.typography.label },
  errorState: { borderRadius: theme.radius.md, borderWidth: redesign.visual.cardBorderWidth, padding: 13, flexDirection: "row", alignItems: "center", gap: 10 },
  errorText: { flex: 1, ...theme.typography.body, fontFamily: theme.typography.label.fontFamily },
  retryButton: { minWidth: 58, minHeight: redesign.control.compactHeight, alignItems: "center", justifyContent: "center" },
  retryText: { ...theme.typography.label },
  emptyState: { alignItems: "center", justifyContent: "center", paddingTop: 60, gap: 12, paddingHorizontal: 24 },
  emptyTitle: { ...theme.typography.h2 },
  emptyText: { ...theme.typography.body },
  addFirstBtn: { minHeight: redesign.control.standardHeight, flexDirection: "row", alignItems: "center", gap: 8, borderRadius: theme.radius.md, paddingHorizontal: 24, justifyContent: "center", marginTop: 8, ...theme.shadows.sm },
  addFirstText: { color: theme.colors.white, ...theme.typography.label },
  addressCard: { flexDirection: "row", alignItems: "flex-start", gap: 12, borderRadius: theme.radius.lg, borderWidth: redesign.visual.cardBorderWidth, padding: 14, ...theme.shadows.sm },
  addressIcon: { width: 42, height: 42, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center" },
  addressInfo: { flex: 1, gap: 4 },
  labelRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  addressLabel: { ...theme.typography.label },
  defaultBadge: { paddingHorizontal: 8, minHeight: 24, justifyContent: "center", borderRadius: theme.radius.pill },
  defaultText: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily },
  addressText: { ...theme.typography.body },
  actionsRow: { flexDirection: "row", gap: 14, marginTop: 8, flexWrap: "wrap" },
  actionBtn: { minHeight: redesign.control.compactHeight, flexDirection: "row", alignItems: "center", gap: 6 },
  actionBtnText: { ...theme.typography.caption, fontFamily: theme.typography.label.fontFamily },
  modalBackdrop: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, backgroundColor: theme.colors.overlay, padding: 20, justifyContent: "center", zIndex: 100 },
  modalCard: { borderRadius: theme.radius.xl, padding: 20, gap: 12, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, ...theme.shadows.md },
  modalTitle: { ...theme.typography.h3 },
  modalBody: { ...theme.typography.body },
  modalRow: { flexDirection: "row", gap: 10, marginTop: 6 },
  modalBtn: { flex: 1, minHeight: redesign.control.standardHeight, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center" },
  modalBtnText: { ...theme.typography.label },
  modalBtnDangerText: { color: theme.colors.white, ...theme.typography.label },
});
