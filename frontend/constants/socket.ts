import { io, Socket } from "socket.io-client";
import { API_URL } from "./Config";

// Lazy-initialized singleton — the io() call is deferred until the socket is
// first accessed so it never blocks module evaluation (avoids the 6000ms
// React Native bridge timeout that fires when this module is imported at
// the top level during static rendering or on app startup).
const globalAny = (typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : {}) as { _globalSocket?: Socket };
let _socket: Socket | null = globalAny._globalSocket || null;

function getCurrentSocketAuth() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const token = window.localStorage.getItem("userToken") || window.localStorage.getItem("token") || undefined;
      const companyCode = window.localStorage.getItem("companyCode") || undefined;
      return { token, companyCode };
    }
  } catch (_e) {}
  return {};
}

function getSocket(): Socket {
  if (_socket) return _socket;

  _socket = io(API_URL, {
    transports: ["websocket", "polling"], // Connect directly via WebSocket first; fall back to polling only if needed
    auth: (cb) => cb(getCurrentSocketAuth()),
    reconnectionAttempts: 20,
    reconnectionDelay: 1500,
    reconnectionDelayMax: 5000,
    timeout: 10000,
    autoConnect: true,
    forceNew: false,
  });

  _socket.on("connect", () => {
    console.log("🔌 Socket connected:", _socket?.id);
  });

  _socket.on("connect_error", (error) => {
    console.warn("🔌 Socket connection error:", error?.message || error);
  });

  globalAny._globalSocket = _socket;
  return _socket;
}

export function reconnectSocketSession(): void {
  if (_socket) {
    _socket.disconnect();
    _socket.connect();
  }
}

export const socket: Socket = new Proxy({} as Socket, {
  get(_target, prop) {
    return (getSocket() as any)[prop];
  },
  set(_target, prop, value) {
    (getSocket() as any)[prop] = value;
    return true;
  },
});
