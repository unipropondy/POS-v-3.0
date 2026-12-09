import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { API_URL } from "../constants/Config";

/* ================= HEARTBEAT SERVICE ================= */
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let lastApiActivityAt = 0;

export const recordApiActivity = () => {
  lastApiActivityAt = Date.now();
};

export const startHeartbeat = () => {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  lastApiActivityAt = Date.now();

  const sendPing = async () => {
    try {
      const state = useAuthStore.getState();
      if (!state.isLoggedIn || !state.user || !state.sessionId) return;

      // Skip redundant ping if an authenticated API call already succeeded within the last 60s
      if (Date.now() - lastApiActivityAt < 60000) return;

      const res = await fetch(`${API_URL}/api/auth/heartbeat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(state.user.companyCode
            ? { "X-Company-Code": String(state.user.companyCode).trim() }
            : {}),
        },
        body: JSON.stringify({
          userId: state.user.userId || (state.user as any).id,
          sessionId: state.sessionId,
        }),
      });

      if (res.ok) {
        lastApiActivityAt = Date.now();
      } else if (res.status === 401) {
        const data = await res.json().catch(() => ({}));
        if (data.sessionRevoked) {
          console.warn(
            "[AuthHeartbeat] Active session revoked or overtaken. Logging out.",
          );
          state.logout(
            data.message || "Your account was signed in on another device.",
          );
        }
      }
    } catch {
      // Ignore transient network errors; keep-alive resumes on next tick
    }
  };

  // Ping every 75s when idle (well within 300s backend timeout)
  heartbeatTimer = setInterval(sendPing, 75000);
};

export const stopHeartbeat = () => {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
};

/* ================= TYPES ================= */

export type UserRole =
  | "ADMIN"
  | "CASHIER"
  | "MANAGER"
  | "SUPERVISOR"
  | "KDS"
  | "WAITER"
  | "OWNER"
  | "KIOSK";

export type AuthUser = {
  userId: string;
  userCode: string;
  userName: string;
  fullName: string;
  role: UserRole;
  roleName: string;
  userGroupId?: string;
  userGroupCode?: string;
  licenseFromDate?: string;
  licenseToDate?: string;
  companyCode?: string;
};

export type FormPermission = {
  canAdd: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canRead: boolean;
};

// Map of FormCode → permissions
export type PermissionsMap = Record<string, FormPermission>;

/* ============================================================
   FormCode → POS Screen mapping (from [dbo].[UserPermission])
   ============================================================
   OPRORD  → Ordering / Tables (main POS flow)
   RPTSAL  → Sales Report
   OPRMBR  → Members
   OPRTEN  → Time Entry / Attendance
   MSTTBL  → Lock Tables / Table Management
   OPRSTK  → KDS (Kitchen Display System / Stock)
   OPROLS  → Held Orders / Online Orders
   VWORDR  → Void Order
   OPRDED  → Daily End / Deductions
   SECUSR  → Security: Users (admin only)
   SECUGR  → Security: User Groups (admin only)
   SECPRM  → Security: Permissions (admin only)
   ============================================================ */

export const FORM_CODES = {
  ORDERING: "OPRORD", // Tables and ordering
  SALES_REPORT: "RPTSAL", // Sales Report
  MEMBERS: "OPRMBR", // Members
  STAFF_ATTENDANCE: "OPRTEN", // Staff Attendance
  TABLES: "MSTTBL", // Lock Tables
  KDS: "OPRSTK", // Kitchen Display / Stock
  HELD_ORDERS: "OPROLS", // Held Orders
  VOID_ORDER: "VWORDR", // Void Orders
  DAILY_END: "OPRDED", // Daily End
} as const;

export type AuthState = {
  user: AuthUser | null;
  isLoggedIn: boolean;
  loginDate: string | null;
  permissions: PermissionsMap;
  permissionsLoaded: boolean;
  token: string | null;
  sessionId: string | null;
  sessionRevokedMessage: string | null;

  setUser: (
    user: AuthUser,
    token?: string,
    loginDate?: string | null,
    sessionId?: string | null,
  ) => void;
  setPermissions: (permissions: PermissionsMap) => void;
  clearSessionRevokedMessage: () => void;
  ensureHeartbeat: () => void;
  logout: (revokedReason?: string) => void;

  // Low-level permission check by FormCode
  can: (formCode: string) => boolean;
  canDelete: (formCode: string) => boolean;

  // High-level screen access checks (mapped to FormCodes)
  canAccessOrdering: () => boolean;
  canAccessSalesReport: () => boolean;
  canAccessMembers: () => boolean;
  canAccessStaffAttendance: () => boolean;
  canAccessLockTables: () => boolean;
  canAccessKDS: () => boolean;
  canAccessHeldOrders: () => boolean;
  canVoidOrder: () => boolean;
  canAccessDayEnd: () => boolean;
  canAccessStoreSettings: () => boolean;
  canAccessReceiptSettings: () => boolean;
  canAccessWaiters: () => boolean;

  // Role helpers
  isAdmin: () => boolean;
  isManager: () => boolean;
  isSupervisor: () => boolean;
  isCashier: () => boolean;
  isWaiter: () => boolean;
  isKDS: () => boolean;
  isKiosk: () => boolean;
};

/* ================= STORE ================= */

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      isLoggedIn: false,
      loginDate: null,
      permissions: {},
      permissionsLoaded: false,
      token: null,
      sessionId: null,
      sessionRevokedMessage: null,

      setUser: (user, token, loginDate, sessionId) => {
        const previousUser = get().user;
        const isCompanyChange =
          !previousUser || previousUser.companyCode !== user.companyCode;

        // Clear in-memory caches
        try {
          const { useMenuStore } = require("./menuStore");
          useMenuStore.getState().clearCache();
          try { require("../constants/socket").reconnectSocketSession(); } catch (_e) {}
        } catch (e) {}

        try {
          const { useActiveOrdersStore } = require("./activeOrdersStore");
          useActiveOrdersStore.setState({ activeOrders: [] });
        } catch (e) {}

        try {
          const { useCartStore } = require("./cartStore");
          useCartStore.getState().clearAllCarts();
        } catch (e) {}

        const salesKeys = [
          "selected_business_date",
          "sales_selected_date",
          "sales_selected_filter",
          "sales_cashier_id",
          "sales_range_start",
          "sales_range_end",
          "sales_payment_modes",
          "sales_order_types",
          "sales_download_filter",
          "sales_sort_order",
        ];

        if (isCompanyChange) {
          salesKeys.forEach((k) => AsyncStorage.removeItem(k).catch(() => {}));
        }

        const nextSessionId =
          sessionId !== undefined ? sessionId : get().sessionId;
        set({
          user,
          token: token || null,
          sessionId: nextSessionId || null,
          sessionRevokedMessage: null,
          isLoggedIn: true,
          loginDate: loginDate || new Date().toISOString().split("T")[0],
        });

        if (nextSessionId) {
          startHeartbeat();
          try {
            const { socket } = require("../constants/socket");
            if (socket && typeof socket.emit === "function") {
              socket.emit("join_session", { sessionId: nextSessionId });
            }
          } catch (e) {}
        }
      },

      setPermissions: (permissions) =>
        set({ permissions, permissionsLoaded: true }),

      clearSessionRevokedMessage: () => set({ sessionRevokedMessage: null }),

      ensureHeartbeat: () => {
        const { isLoggedIn, sessionId } = get();
        if (isLoggedIn && sessionId && !heartbeatTimer) {
          startHeartbeat();
          try {
            const { socket } = require("../constants/socket");
            if (socket && typeof socket.emit === "function") {
              socket.emit("join_session", { sessionId });
            }
          } catch (e) {}
        }
      },

      logout: (revokedReason) => {
        const { user, sessionId, token } = get();
        stopHeartbeat();

        // Only notify server to delete session on voluntary logout (not when already revoked)
        if (!revokedReason && user && sessionId) {
          try {
            fetch(`${API_URL}/api/auth/logout`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(user.companyCode
                  ? { "X-Company-Code": String(user.companyCode).trim() }
                  : {}),
              },
              body: JSON.stringify({
                userId: user.userId || (user as any).id,
                sessionId,
              }),
            }).catch(() => {});
          } catch (e) {}
        }

        try {
          const { useMenuStore } = require("./menuStore");
          useMenuStore.getState().clearCache();
          try { require("../constants/socket").reconnectSocketSession(); } catch (_e) {}
        } catch (e) {}

        try {
          const { useActiveOrdersStore } = require("./activeOrdersStore");
          useActiveOrdersStore.setState({ activeOrders: [] });
        } catch (e) {}

        try {
          const { useCartStore } = require("./cartStore");
          useCartStore.getState().clearAllCarts();
        } catch (e) {}

        const salesKeys = [
          "selected_business_date",
          "sales_selected_date",
          "sales_selected_filter",
          "sales_cashier_id",
          "sales_range_start",
          "sales_range_end",
          "sales_payment_modes",
          "sales_order_types",
          "sales_download_filter",
          "sales_sort_order",
        ];
        salesKeys.forEach((k) => AsyncStorage.removeItem(k).catch(() => {}));

        try {
          const { usePaymentSettingsStore } = require("./paymentSettingsStore");
          usePaymentSettingsStore.getState().reset();
        } catch {}
        try {
          const { useGeneralSettingsStore } = require("./generalSettingsStore");
          useGeneralSettingsStore.getState().reset();
        } catch {}
        try {
          const { useCompanySettingsStore } = require("./companySettingsStore");
          useCompanySettingsStore.getState().reset();
        } catch {}

        set({
          user: null,
          token: null,
          sessionId: null,
          sessionRevokedMessage:
            typeof revokedReason === "string" && revokedReason
              ? revokedReason
              : null,
          isLoggedIn: false,
          permissions: {},
          permissionsLoaded: false,
          loginDate: null,
        });
      },

      /* ─── Low-level: check if user can READ a given FormCode ─── */
      can: (formCode) => {
        const { permissions, user } = get();
        if (user?.role === "ADMIN" || user?.role === "MANAGER") return true;
        const perm = permissions[formCode];
        return perm?.canRead === true;
      },

      canDelete: (formCode) => {
        const { permissions, user } = get();
        if (user?.role === "ADMIN" || user?.role === "MANAGER") return true;
        const perm = permissions[formCode];
        return perm?.canDelete === true;
      },

      /* ─── High-level screen access helpers ─── */
      canAccessOrdering: () => get().can(FORM_CODES.ORDERING),
      canAccessSalesReport: () => get().can(FORM_CODES.SALES_REPORT),
      canAccessMembers: () => get().can(FORM_CODES.MEMBERS),
      canAccessStaffAttendance: () => get().can(FORM_CODES.STAFF_ATTENDANCE),
      canAccessLockTables: () => get().can(FORM_CODES.TABLES),
      canAccessKDS: () => get().can(FORM_CODES.KDS),
      canAccessHeldOrders: () => get().can(FORM_CODES.HELD_ORDERS),
      canVoidOrder: () => get().can(FORM_CODES.VOID_ORDER),
      canAccessDayEnd: () => get().can(FORM_CODES.DAILY_END),
      canAccessStoreSettings: () => {
        const role = get().user?.role;
        return (
          role === "ADMIN" ||
          role === "MANAGER" ||
          role === "OWNER" ||
          role === "WAITER"
        );
      },
      canAccessReceiptSettings: () => {
        const role = get().user?.role;
        return (
          role === "ADMIN" ||
          role === "MANAGER" ||
          role === "OWNER" ||
          role === "WAITER"
        );
      },
      canAccessWaiters: () => {
        const role = get().user?.role;
        return (
          role === "ADMIN" ||
          role === "MANAGER" ||
          role === "OWNER" ||
          role === "WAITER"
        );
      },

      /* ─── Role helpers ─── */
      isAdmin: () => get().user?.role === "ADMIN",
      isManager: () => get().user?.role === "MANAGER",
      isSupervisor: () => get().user?.role === "SUPERVISOR",
      isCashier: () => get().user?.role === "CASHIER",
      isWaiter: () => get().user?.role === "WAITER",
      isKDS: () => get().user?.role === "KDS",
      isKiosk: () => {
        const u = get().user;
        const role = String(u?.role || "").toUpperCase();
        const roleName = String(u?.roleName || "").toUpperCase();
        return role === "KIOSK" || roleName === "KIOSK";
      },
    }),
    {
      name: "auth-storage",
      storage: createJSONStorage(() =>
        Platform.OS === "web" ? window.sessionStorage : AsyncStorage,
      ),
      // Only persist what's needed — no function fields
      partialize: (state) => ({
        user: state.user,
        isLoggedIn: state.isLoggedIn,
        permissions: state.permissions,
        permissionsLoaded: state.permissionsLoaded,
        token: state.token,
        loginDate: state.loginDate,
        sessionId: state.sessionId,
      }),
    },
  ),
);
