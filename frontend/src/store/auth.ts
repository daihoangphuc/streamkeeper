import { create } from "zustand"
import { persist, createJSONStorage } from "zustand/middleware"

/*
 * The API key is a bearer credential. Per the guardrails we do NOT put it in
 * localStorage (readable by any injected script for the lifetime of the origin).
 * We keep it in memory and mirror it to sessionStorage so a full refresh in the
 * same tab stays logged in, while closing the tab drops the key. This still has
 * residual XSS exposure (any script running in this origin can read
 * sessionStorage); the backend does not currently offer an httpOnly-cookie
 * login, which would be the stronger option. Documented trade-off, not silent.
 */
interface AuthState {
  apiKey: string | null
  setApiKey: (key: string) => void
  clear: () => void
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set) => ({
      apiKey: null,
      setApiKey: (key) => set({ apiKey: key.trim() }),
      clear: () => set({ apiKey: null }),
    }),
    {
      name: "sk-auth",
      storage: createJSONStorage(() => sessionStorage),
    },
  ),
)

export function getApiKey(): string | null {
  return useAuthStore.getState().apiKey
}

export function isAuthenticated(): boolean {
  return Boolean(useAuthStore.getState().apiKey)
}
