import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

const DEVICE_ID_KEY = "pos_persistent_device_id";
let cachedDeviceId: string | null = null;

function generateUuidV4(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Returns a persistent device identifier stored in localStorage (Web) or AsyncStorage (Native).
 * Survives tab closes and app restarts so a browser/tablet re-logging in reuses its own slot.
 */
export async function getPersistentDeviceId(): Promise<string> {
  if (cachedDeviceId) return cachedDeviceId;

  try {
    if (Platform.OS === "web" && typeof window !== "undefined" && window.localStorage) {
      const existing = window.localStorage.getItem(DEVICE_ID_KEY);
      if (existing && existing.trim().length > 8) {
        cachedDeviceId = existing.trim();
        return cachedDeviceId;
      }
      const created = `web_${generateUuidV4()}`;
      window.localStorage.setItem(DEVICE_ID_KEY, created);
      cachedDeviceId = created;
      return created;
    }

    const stored = await AsyncStorage.getItem(DEVICE_ID_KEY);
    if (stored && stored.trim().length > 8) {
      cachedDeviceId = stored.trim();
      return cachedDeviceId;
    }
    const created = `${Platform.OS}_${generateUuidV4()}`;
    await AsyncStorage.setItem(DEVICE_ID_KEY, created);
    cachedDeviceId = created;
    return created;
  } catch {
    const fallback = `${Platform.OS}_${generateUuidV4()}`;
    cachedDeviceId = fallback;
    return fallback;
  }
}

export function getDeviceDisplayName(): string {
  if (Platform.OS === "web") {
    try {
      const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
      let browser = "Browser";
      if (ua.includes("Edg")) browser = "Edge";
      else if (ua.includes("Chrome")) browser = "Chrome";
      else if (ua.includes("Firefox")) browser = "Firefox";
      else if (ua.includes("Safari")) browser = "Safari";

      let os = "Web";
      if (ua.includes("Windows")) os = "Windows";
      else if (ua.includes("Android")) os = "Android Web";
      else if (ua.includes("Mac OS") || ua.includes("Macintosh")) os = "Mac";
      else if (ua.includes("iPad") || ua.includes("iPhone")) os = "iOS Web";

      return `${os} (${browser})`;
    } catch {
      return "Web Browser";
    }
  }
  if (Platform.OS === "android") return "Android POS";
  if (Platform.OS === "ios") return "iOS POS";
  return `POS (${Platform.OS})`;
}
