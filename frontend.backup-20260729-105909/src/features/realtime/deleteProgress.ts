import { create } from "zustand"

export interface DeleteProgressData {
  recording_id: string
  done: number
  total: number
  percent: number
  state: string
  error?: string
  updatedAt: number
}

interface DeleteProgressState {
  progressByRecording: Record<string, DeleteProgressData>
  setDeleteProgress: (data: Omit<DeleteProgressData, "updatedAt">) => void
  removeDeleteProgress: (recordingId: string) => void
  clearDeleteProgress: () => void
  purgeExpired: () => string[]
  touchAll: () => void
}

export const useDeleteProgressStore = create<DeleteProgressState>((set, get) => ({
  progressByRecording: {},
  setDeleteProgress: (data) =>
    set((state) => ({
      progressByRecording: {
        ...state.progressByRecording,
        [data.recording_id]: { ...data, updatedAt: Date.now() },
      },
    })),
  removeDeleteProgress: (recordingId) =>
    set((state) => {
      const next = { ...state.progressByRecording }
      delete next[recordingId]
      return { progressByRecording: next }
    }),
  clearDeleteProgress: () => set({ progressByRecording: {} }),
  purgeExpired: () => {
    const now = Date.now()
    const current = get().progressByRecording
    const expiredIds: string[] = []
    const next: Record<string, DeleteProgressData> = {}
    for (const [id, item] of Object.entries(current)) {
      if (now - item.updatedAt > 300000) {
        expiredIds.push(id)
      } else {
        next[id] = item
      }
    }
    if (expiredIds.length > 0) {
      set({ progressByRecording: next })
    }
    return expiredIds
  },
  touchAll: () =>
    set((state) => {
      const next = { ...state.progressByRecording }
      const now = Date.now()
      for (const id of Object.keys(next)) {
        next[id] = { ...next[id], updatedAt: now }
      }
      return { progressByRecording: next }
    }),
}))
