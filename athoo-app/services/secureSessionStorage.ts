import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

const SECURE_PREFIX = "athoo.secure.";
// A legacy read may itself write a value. Serialize per key even for
// device/biometric callers outside the credential owner; prune settled lanes.
const keyOperations = new Map<string, Promise<void>>();
function withKey<T>(key: string, work: () => Promise<T>): Promise<T> {
  const task = (keyOperations.get(key) ?? Promise.resolve()).then(work);
  const settled = task.then(() => undefined, () => undefined);
  keyOperations.set(key, settled);
  void settled.then(() => { if (keyOperations.get(key) === settled) keyOperations.delete(key); });
  return task;
}

async function loadSecureStore() {
  if (Platform.OS === "web") return null;
  try {
    return await import("expo-secure-store");
  } catch {
    return null;
  }
}

export async function getSecureItem(key: string): Promise<string | null> {
  return withKey(key, async () => {
    const secure = await loadSecureStore();
    if (secure) {
      const value = await secure.getItemAsync(`${SECURE_PREFIX}${key}`);
      if (value) return value;

      // One-time migration from older AsyncStorage releases.
      const legacy = await AsyncStorage.getItem(key);
      if (legacy) {
        await secure.setItemAsync(`${SECURE_PREFIX}${key}`, legacy, {
          keychainAccessible: secure.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
        });
        await AsyncStorage.removeItem(key);
        return legacy;
      }
      return null;
    }

    return AsyncStorage.getItem(key);
  });
}

export async function setSecureItem(key: string, value: string): Promise<void> {
  return withKey(key, async () => {
    const secure = await loadSecureStore();
    if (secure) {
      await secure.setItemAsync(`${SECURE_PREFIX}${key}`, value, {
        keychainAccessible: secure.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      });
      await AsyncStorage.removeItem(key).catch(() => {});
      return;
    }
    await AsyncStorage.setItem(key, value);
  });
}

export async function removeSecureItem(key: string): Promise<void> {
  return withKey(key, async () => {
    const secure = await loadSecureStore();
    if (secure) {
      await secure.deleteItemAsync(`${SECURE_PREFIX}${key}`).catch(() => {});
    }
    await AsyncStorage.removeItem(key).catch(() => {});
  });
}

/** Credential cleanup must know whether deletion succeeded. Do not let the
 * legacy migration source survive a failed SecureStore deletion. */
export async function removeSessionCredential(key: string): Promise<void> {
  return withKey(key, async () => {
    const secure = await loadSecureStore();
    const results = await Promise.allSettled([
      secure ? secure.deleteItemAsync(`${SECURE_PREFIX}${key}`) : Promise.resolve(),
      AsyncStorage.removeItem(key),
    ]);
    if (results.some(result => result.status === "rejected")) {
      throw new Error("Athoo could not remove a saved session value.");
    }
  });
}
