import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { Platform } from 'react-native';
import { API_URL } from '../constants/Config';

/**
 * Platform-aware persistent storage — same pattern as companySettingsStore.
 */
const getStorage = () => {
  if (Platform.OS === 'web') {
    return {
      getItem: (key: string) => Promise.resolve(localStorage.getItem(key)),
      setItem: (key: string, value: string) =>
        Promise.resolve(localStorage.setItem(key, value)),
      removeItem: (key: string) =>
        Promise.resolve(localStorage.removeItem(key)),
    };
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('@react-native-async-storage/async-storage').default;
};

export interface PaymentSettings {
  upiId: string | null;
  payNowQrUrl: string | null;
  shopName: string;
  customerSideDisplay: boolean;
  gstPercentage?: number;
}

export interface CachedPaymentMethod {
  payMode: string;
  description: string;
  position: number;
  active: any;
  commission: number;
  serviceCharge: number;
  isEntertainment: boolean;
  isVoucher: boolean;
  yeahPayEnabled: boolean;
  deviceSn: string | null;
  deviceSalt: string | null;
}

const PAYMENT_SETTINGS_TTL_MS = 60000;

interface PaymentSettingsState {
  settings: PaymentSettings;
  loading: boolean;
  paymentMethods: CachedPaymentMethod[];
  hasLoadedMethods: boolean;
  lastSettingsFetchedAt: number | null;
  lastMethodsFetchedAt: number | null;
  tenantKey: string | null;
  fetchSettings: (force?: boolean) => Promise<void>;
  fetchPaymentMethods: (force?: boolean) => Promise<void>;
  updateSettings: (newSettings: Partial<PaymentSettings>) => void;
  reset: () => void;
}

const DEFAULT_PAYMENT_SETTINGS: PaymentSettings = {
  upiId: null,
  payNowQrUrl: null,
  shopName: 'My Restaurant',
  customerSideDisplay: true,
};

async function readAuthMeta(): Promise<{ token: string | null; tenantKey: string | null }> {
  try {
    const storage = getStorage();
    const authData = await storage.getItem('auth-storage');
    if (authData) {
      const parsed = JSON.parse(authData);
      const token = parsed.state?.token || null;
      const rawCompany = parsed.state?.user?.companyCode || parsed.state?.user?.databaseName || null;
      const tenantKey = rawCompany ? String(rawCompany).trim().toUpperCase() : null;
      return { token, tenantKey };
    }
  } catch {}
  return { token: null, tenantKey: null };
}

export const usePaymentSettingsStore = create<PaymentSettingsState>()(
  persist(
    (set, get) => ({
      settings: { ...DEFAULT_PAYMENT_SETTINGS },
      loading: false,
      paymentMethods: [],
      hasLoadedMethods: false,
      lastSettingsFetchedAt: null,
      lastMethodsFetchedAt: null,
      tenantKey: null,

      fetchSettings: async (force = false) => {
        const { token, tenantKey } = await readAuthMeta();
        const state = get();
        const tenantChanged = Boolean(tenantKey && state.tenantKey && tenantKey !== state.tenantKey);
        const isFresh =
          !force &&
          !tenantChanged &&
          state.lastSettingsFetchedAt !== null &&
          Date.now() - state.lastSettingsFetchedAt < PAYMENT_SETTINGS_TTL_MS;
        if (isFresh) return;

        set({ loading: true });
        try {
          const response = await fetch(`${API_URL}/api/settings`, {
            headers: {
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              ...(tenantKey ? { 'X-Company-Code': tenantKey } : {}),
            },
          });
          const data = await response.json();
          if (data) {
            set({
              settings: {
                upiId: data.UPI_ID || null,
                payNowQrUrl: data.PayNow_QR_Url || null,
                shopName: data.ShopName || 'My Restaurant',
                customerSideDisplay:
                  data.CustomerSideDisplay !== undefined
                    ? Boolean(data.CustomerSideDisplay)
                    : true,
              },
              lastSettingsFetchedAt: Date.now(),
              tenantKey: tenantKey || state.tenantKey,
            });
          }
        } catch (error) {
          console.error('❌ [PaymentSettingsStore] Fetch Error:', error);
        } finally {
          set({ loading: false });
        }
      },

      fetchPaymentMethods: async (force = false) => {
        const { token, tenantKey } = await readAuthMeta();
        const state = get();
        const tenantChanged = Boolean(tenantKey && state.tenantKey && tenantKey !== state.tenantKey);
        const isFresh =
          !force &&
          !tenantChanged &&
          state.hasLoadedMethods &&
          state.lastMethodsFetchedAt !== null &&
          Date.now() - state.lastMethodsFetchedAt < PAYMENT_SETTINGS_TTL_MS;
        if (isFresh) return;

        try {
          const res = await fetch(`${API_URL}/api/sales/payment-methods`, {
            headers: {
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
          });
          if (!res.ok) return;
          const data: any[] = await res.json();
          const mapped: CachedPaymentMethod[] = data.map((d) => ({
            payMode: (d.payMode || '').trim(),
            description: (d.description || d.payMode || '').trim(),
            position: d.Position || d.position || 0,
            active: d.active,
            commission: parseFloat(d.commission) || 0,
            serviceCharge: parseFloat(d.serviceCharge) || 0,
            isEntertainment: d.isEntertainment === 1 || d.isEntertainment === true,
            isVoucher: d.isVoucher === 1 || d.isVoucher === true,
            yeahPayEnabled: d.YeahPayEnabled === 1 || d.YeahPayEnabled === true || d.yeahPayEnabled === 1 || d.yeahPayEnabled === true,
            deviceSn: (d.DeviceSN || d.deviceSn || '').trim() || null,
            deviceSalt: (d.DeviceSalt || d.deviceSalt || '').trim() || null,
          }));
          set({
            paymentMethods: mapped,
            hasLoadedMethods: true,
            lastMethodsFetchedAt: Date.now(),
            tenantKey: tenantKey || state.tenantKey,
          });
        } catch (error) {
          console.error('❌ [PaymentSettingsStore] fetchPaymentMethods Error:', error);
        }
      },

      updateSettings: (newSettings) => {
        set((state) => ({
          settings: { ...state.settings, ...newSettings },
        }));
      },

      reset: () => {
        set({
          settings: { ...DEFAULT_PAYMENT_SETTINGS },
          loading: false,
          paymentMethods: [],
          hasLoadedMethods: false,
          lastSettingsFetchedAt: null,
          lastMethodsFetchedAt: null,
          tenantKey: null,
        });
      },
    }),
    {
      name: 'payment-settings-storage',
      storage: createJSONStorage(getStorage),
      partialize: (state) => ({
        settings: state.settings,
        paymentMethods: state.paymentMethods,
        hasLoadedMethods: state.hasLoadedMethods,
        lastSettingsFetchedAt: state.lastSettingsFetchedAt,
        lastMethodsFetchedAt: state.lastMethodsFetchedAt,
        tenantKey: state.tenantKey,
      }),
    },
  ),
);
