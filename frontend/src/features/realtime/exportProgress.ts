import { create } from "zustand"

export interface ExportProgressData {
  jobId: string
  recordingId: string
  state: string
  /** queued | downloading | remuxing | done | failed */
  phase?: string
  percent: number
  queuePosition: number
  error?: string | null
  updatedAt: number
}

interface ExportProgressState {
  progressByRecording: Record<string, ExportProgressData>
  ownedJobIds: string[]
  setExportProgress: (data: Omit<ExportProgressData, "updatedAt">) => void
  removeExportProgress: (recordingId: string) => void
  clearExportProgress: () => void
  purgeExpired: () => string[]
  touchAll: () => void
  markOwnedJob: (jobId: string) => void
  isOwnedJob: (jobId: string) => boolean
  unmarkOwnedJob: (jobId: string) => void
}

export const useExportProgressStore = create<ExportProgressState>((set, get) => ({
  progressByRecording: {},
  ownedJobIds: [],
  setExportProgress: (data) =>
    set((state) => ({
      progressByRecording: {
        ...state.progressByRecording,
        [data.recordingId]: { ...data, updatedAt: Date.now() },
      },
    })),
  removeExportProgress: (recordingId) =>
    set((state) => {
      const next = { ...state.progressByRecording }
      delete next[recordingId]
      return { progressByRecording: next }
    }),
  clearExportProgress: () => set({ progressByRecording: {}, ownedJobIds: [] }),
  purgeExpired: () => {
    const now = Date.now()
    const current = get().progressByRecording
    const expiredIds: string[] = []
    const next: Record<string, ExportProgressData> = {}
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
    return expiredIds;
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
  markOwnedJob: (jobId) =>
    set((state) => {
      if (state.ownedJobIds.includes(jobId)) {
        return {}
      }
      return { ownedJobIds: [...state.ownedJobIds, jobId] }
    }),
  isOwnedJob: (jobId) => get().ownedJobIds.includes(jobId),
  unmarkOwnedJob: (jobId) =>
    set((state) => ({
      ownedJobIds: state.ownedJobIds.filter((id) => id !== jobId),
    })),
}))
