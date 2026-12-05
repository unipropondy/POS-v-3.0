function resolveRootKioskUrl(): string {
  const appEnv = String(process.env.EXPO_PUBLIC_APP_ENV || "").trim().toLowerCase();
  if (appEnv !== "staging") {
    throw new Error(`FATAL [StagingGuard]: EXPO_PUBLIC_APP_ENV must be "staging" (received: ${appEnv || "<missing>"}).`);
  }
  const url = String(process.env.EXPO_PUBLIC_KIOSK_API_URL || process.env.EXPO_PUBLIC_API_URL || "").trim();
  if (!url) {
    throw new Error("FATAL [StagingGuard]: EXPO_PUBLIC_KIOSK_API_URL or EXPO_PUBLIC_API_URL is required in staging.");
  }
  return url.replace(/\/+$/, "");
}

export const BASE_URL = resolveRootKioskUrl();
export const API_URL = BASE_URL;
export const API = `${BASE_URL}/api`;
export const API_BASE = API;

export default API;
