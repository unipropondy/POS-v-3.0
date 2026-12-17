import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { Platform } from 'react-native';
import { socket } from '../constants/socket';

/**
 * Platform-aware persistent storage — same pattern as other stores.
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

export interface Terminal {
  TerminalCode: string;
  TerminalName: string;
}

interface TerminalState {
  terminalCode: string | null;
  terminalName: string | null;
  isConfigured: boolean;
  setTerminal: (code: string, name: string) => void;
  clearTerminal: () => void;
  joinSocketRoom: () => void;
}

export const useTerminalStore = create<TerminalState>()(
  persist(
    (set, get) => ({
      terminalCode: null,
      terminalName: null,
      isConfigured: false,

      setTerminal: (code, name) => {
        set({ terminalCode: code, terminalName: name, isConfigured: true });
        socket.emit('join_terminal', { terminalCode: code });
        console.log(
          `🖥️ [TerminalStore] Terminal set to: ${code} (${name}) | Joined room: terminal_${code}`,
        );
      },

      clearTerminal: () => {
        set({ terminalCode: null, terminalName: null, isConfigured: false });
        console.log('🖥️ [TerminalStore] Terminal configuration cleared.');
      },

      joinSocketRoom: () => {
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            const rawAuth = window.localStorage.getItem('auth-storage');
            if (rawAuth) {
              const loggedUser = JSON.parse(rawAuth)?.state?.user;
              const uid = loggedUser?.userId || loggedUser?.userName;
              const uname = loggedUser?.fullName || loggedUser?.userName || String(uid || '');
              if (uid) {
                const loginCode = `USER_${String(uid)}`;
                if (get().terminalCode !== loginCode) {
                  set({ terminalCode: loginCode, terminalName: uname, isConfigured: true });
                }
                socket.emit('join_terminal', { terminalCode: loginCode });
                console.log(`🖥️ [TerminalStore] Joined login socket room: terminal_${loginCode}`);
                return;
              }
            }
          }
        } catch (_) {}

        const { terminalCode, isConfigured } = get();
        if (!isConfigured || !terminalCode) {
          console.log('🖥️ [TerminalStore] joinSocketRoom: No terminal configured, skipping.');
          return;
        }
        socket.emit('join_terminal', { terminalCode });
        console.log(`🖥️ [TerminalStore] Re-joined socket room: terminal_${terminalCode}`);
      },
    }),
    {
      name: 'terminal-config-storage',
      storage: createJSONStorage(getStorage),
      onRehydrateStorage: () => (state) => {
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            const rawAuth = window.localStorage.getItem('auth-storage');
            if (rawAuth) {
              const loggedUser = JSON.parse(rawAuth)?.state?.user;
              const uid = loggedUser?.userId || loggedUser?.userName;
              const uname = loggedUser?.fullName || loggedUser?.userName || String(uid || '');
              if (uid && state) {
                const loginCode = `USER_${String(uid)}`;
                if (state.terminalCode !== loginCode || state.terminalName !== uname) {
                  state.setTerminal(loginCode, uname);
                }
              }
            }
          }
        } catch (_) {}
      },
    },
  ),
);
