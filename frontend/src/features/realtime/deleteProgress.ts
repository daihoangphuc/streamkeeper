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
}

export const useDeleteProgressStore = create<DeleteProgressState>((set) => ({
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
}))
