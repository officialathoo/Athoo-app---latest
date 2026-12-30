import { Alert, Platform } from "react-native";
import * as ImagePicker from "expo-image-picker";
import { normalizePickedMedia, UNREADABLE_MEDIA_MESSAGE } from "./pickedMedia";
import { ensureCameraPermission as ensureCameraPermissionCore, ensurePhotoLibraryPermission, openAppSettings } from "../lib/permissions";

type PickOptions = ImagePicker.ImagePickerOptions;

export function checkedPickerResult(result: unknown): ImagePicker.ImagePickerResult {
  const normalized = normalizePickedMedia(result);
  if (normalized) return normalized as ImagePicker.ImagePickerResult;
  Alert.alert("File unavailable", UNREADABLE_MEDIA_MESSAGE);
  return { canceled: true, assets: null };
}

function permissionSettingsAlert(title: string, message: string) {
  Alert.alert(title, message, [
    { text: "Cancel", style: "cancel" },
    { text: "Open Settings", onPress: () => openAppSettings().catch(() => {}) },
  ]);
}

export async function ensureGalleryPermission(): Promise<boolean> {
  // Ask through expo-image-picker first because iOS limited-library permissions
  // can be reported differently than generic MediaLibrary permissions.
  try {
    const current = await ImagePicker.getMediaLibraryPermissionsAsync();
    if (current.status === "granted") return true;
    const asked = await ImagePicker.requestMediaLibraryPermissionsAsync(false);
    if (asked.status === "granted") return true;
  } catch {}
  const result = await ensurePhotoLibraryPermission({
    rationaleTitle: "Gallery permission required",
    rationaleBody:
      "Athoo needs Photos/Gallery access so you can upload booking videos, documents, payment screenshots, profile images, and support ticket media.",
  });
  return result === "granted";
}

export async function ensureCameraPermission(): Promise<boolean> {
  try {
    const current = await ImagePicker.getCameraPermissionsAsync();
    if (current.status === "granted") return true;
    const asked = await ImagePicker.requestCameraPermissionsAsync();
    if (asked.status === "granted") return true;
  } catch {}
  const result = await ensureCameraPermissionCore({
    rationaleTitle: "Camera permission required",
    rationaleBody:
      "Athoo needs Camera access so you can take photos or videos for bookings, documents, payment screenshots, and support tickets.",
  });
  return result === "granted";
}

function normalizeOptions(options: PickOptions): PickOptions {
  return {
    quality: 0.8,
    ...options,
    // Respect the caller's editing policy. Document/evidence flows can pass
    // allowsEditing: false, while image/profile flows may enable native manual crop.
    ...(Platform.OS === "ios" && (ImagePicker as any).UIImagePickerPreferredAssetRepresentationMode?.Compatible
      ? { preferredAssetRepresentationMode: (ImagePicker as any).UIImagePickerPreferredAssetRepresentationMode.Compatible }
      : {}),
  } as PickOptions;
}


function normalizeMediaTypesForPicker(options: PickOptions): PickOptions[] {
  const base = normalizeOptions(options) as any;
  const raw = JSON.stringify(base.mediaTypes || "").toLowerCase();
  const wantsVideo = raw.includes("video");
  const wantsImage = raw.includes("image") || raw.includes("photo") || !wantsVideo;
  const optsNoMedia = { ...base };
  delete optsNoMedia.mediaTypes;

  const attempts: any[] = [];
  if (wantsVideo && wantsImage) attempts.push({ ...optsNoMedia, mediaTypes: ["images", "videos"] });
  if (wantsVideo && !wantsImage) attempts.push({ ...optsNoMedia, mediaTypes: ["videos"] });
  if (!wantsVideo && wantsImage) attempts.push({ ...optsNoMedia, mediaTypes: ["images"] });
  // Legacy Expo fallback for older/dev clients.
  if (wantsVideo && wantsImage) attempts.push({ ...optsNoMedia, mediaTypes: (ImagePicker as any).MediaTypeOptions?.All });
  else if (wantsVideo) attempts.push({ ...optsNoMedia, mediaTypes: (ImagePicker as any).MediaTypeOptions?.Videos });
  else attempts.push({ ...optsNoMedia, mediaTypes: (ImagePicker as any).MediaTypeOptions?.Images });
  // Final fallback: let the native picker decide.
  attempts.push(optsNoMedia);
  return attempts.filter((x) => x.mediaTypes !== undefined || x === optsNoMedia) as PickOptions[];
}

function pickerFailedAlert(source: "gallery" | "camera") {
  const title = source === "gallery" ? "Gallery did not open" : "Camera did not open";
  const body =
    source === "gallery"
      ? Platform.OS === "ios"
        ? "Please allow Photos access for Athoo in iPhone Settings, then try again."
        : "Please allow Photos/Gallery access for Athoo in phone Settings, then try again."
      : "Please allow Camera access for Athoo in phone Settings, then try again.";
  permissionSettingsAlert(title, body);
}

export async function pickFromGallery(options: PickOptions): Promise<ImagePicker.ImagePickerResult | null> {
  const ok = await ensureGalleryPermission();
  if (!ok) return null;
  let lastError: unknown = null;
  for (const attempt of normalizeMediaTypesForPicker(options)) {
    try {
      return checkedPickerResult(await ImagePicker.launchImageLibraryAsync(attempt as any));
    } catch (error) {
      lastError = error;
    }
  }
  pickerFailedAlert("gallery");
  return null;
}

export async function pickFromCamera(options: PickOptions): Promise<ImagePicker.ImagePickerResult | null> {
  const ok = await ensureCameraPermission();
  if (!ok) return null;
  // Video recording also needs microphone permission on many phones. Request it before opening camera.
  const wantsVideo = JSON.stringify((options as any).mediaTypes || "").toLowerCase().includes("video");
  if (wantsVideo) {
    try {
      const { ensureMicrophonePermission } = await import("../lib/permissions");
      await ensureMicrophonePermission({
        rationaleTitle: "Microphone required for video",
        rationaleBody: "Athoo needs microphone access to record booking videos with sound.",
      });
    } catch {}
  }
  for (const attempt of normalizeMediaTypesForPicker(options)) {
    try {
      return checkedPickerResult(await ImagePicker.launchCameraAsync(attempt as any));
    } catch {}
  }
  pickerFailedAlert("camera");
  return null;
}

export type ImageSourceChoiceCopy = {
  title?: string;
  message?: string;
  camera?: string;
  gallery?: string;
  cancel?: string;
};

/**
 * Gives users both required Athoo media sources without forcing document crop.
 * The promise resolves once a source is selected, dismissed, or cancelled.
 */
export function pickImageWithSourceChoice(
  options: PickOptions,
  copy: ImageSourceChoiceCopy = {},
): Promise<ImagePicker.ImagePickerResult | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: ImagePicker.ImagePickerResult | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const openCamera = async () => finish(await pickFromCamera(options));
    const openGallery = async () => finish(await pickFromGallery(options));

    Alert.alert(
      copy.title || "Add photo",
      copy.message || "Choose how you want to add this photo.",
      [
        { text: copy.camera || "Camera", onPress: openCamera },
        { text: copy.gallery || "Gallery", onPress: openGallery },
        { text: copy.cancel || "Cancel", style: "cancel", onPress: () => finish(null) },
      ],
      { cancelable: true, onDismiss: () => finish(null) },
    );
  });
}
