export const BASE_URL = (
  process.env.EXPO_PUBLIC_KIOSK_API_URL ||
  process.env.EXPO_PUBLIC_API_URL ||
  "https://pos-v-20-production.up.railway.app"
).replace(/\/+$/, "");
export const API_URL = BASE_URL;
export const API = `${BASE_URL}/api`;
export const API_BASE = API;

export default API;
