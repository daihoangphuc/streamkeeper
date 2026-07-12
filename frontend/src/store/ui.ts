import { create } from "zustand"
import { persist } from "zustand/middleware"

type Theme = "dark" | "light" | "system"

interface UiState {
  theme: Theme
  sidebarCollapsed: boolean
  commandOpen: boolean
  setTheme: (t: Theme) => void
  toggleSidebar: () => void
  setCommandOpen: (open: boolean) => void
}

export const useUiStore = create<UiState>()(
  persist(
    (set, get) => ({
      theme: "system",
      sidebarCollapsed: false,
      commandOpen: false,
      setTheme: (theme) => {
        set({ theme })
        applyTheme(theme)
      },
      toggleSidebar: () => set({ sidebarCollapsed: !get().sidebarCollapsed }),
      setCommandOpen: (commandOpen) => set({ commandOpen }),
    }),
    { name: "sk-ui" },
  ),
)

export function resolveTheme(theme: Theme): "dark" | "light" {
  if (theme === "system") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
  }
  return theme
}

export function applyTheme(theme: Theme) {
  const resolved = resolveTheme(theme)
  const root = document.documentElement
  root.classList.toggle("dark", resolved === "dark")
  root.style.colorScheme = resolved
}

export function initTheme() {
  const theme = useUiStore.getState().theme
  applyTheme(theme)
  // React to OS changes while in "system" mode.
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (useUiStore.getState().theme === "system") applyTheme("system")
  })
}
