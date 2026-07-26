import { create } from "zustand"

export interface UploadProgressData {
  session_id: string
  phase: string
  done: number
  total: number
  bytes_done: number
  bytes_total: number
  percent: number
  eta_seconds: number | null
  updatedAt: number
}

interface UploadProgressState {
  progressBySession: Record<string, UploadProgressData>
  setProgress: (data: Omit<UploadProgressData, "updatedAt">) => void
  removeProgress: (sessionId: string) => void
}

export const useUploadProgressStore = create<UploadProgressState>((set) => ({
  progressBySession: {},
  setProgress: (data) =>
    set((state) => ({
      progressBySession: {
        ...state.progressBySession,
        [data.session_id]: { ...data, updatedAt: Date.now() },
      },
    })),
  removeProgress: (sessionId) =>
    set((state) => {
      const next = { ...state.progressBySession }
      delete next[sessionId]
      return { progressBySession: next }
    }),
}))
