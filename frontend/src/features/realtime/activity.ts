import { create } from "zustand"

export interface ActivityItem {
  id: string
  kind: "live" | "offline" | "started" | "completed" | "failed"
  targetId?: string
  sessionId?: string
  message: string
  at: number
}

interface ActivityState {
  items: ActivityItem[]
  push: (item: Omit<ActivityItem, "id" | "at">) => void
  clear: () => void
}

const MAX_ITEMS = 50

export const useActivityStore = create<ActivityState>((set) => ({
  items: [],
  push: (item) =>
    set((state) => ({
      items: [{ ...item, id: crypto.randomUUID(), at: Date.now() }, ...state.items].slice(0, MAX_ITEMS),
    })),
  clear: () => set({ items: [] }),
}))
