import { create } from "zustand"

export interface UploadProgressData {
  session_id: string
  target_id?: string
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
  progressByTarget: Record<string, UploadProgressData>
  setProgress: (data: Omit<UploadProgressData, "updatedAt">) => void
  removeProgress: (sessionId: string) => void
  clearProgress: () => void
  purgeExpired: () => string[]
  touchAll: () => void
}

export const useUploadProgressStore = create<UploadProgressState>((set, get) => ({
  progressBySession: {},
  progressByTarget: {},
  setProgress: (data) =>
    set((state) => {
      const entry: UploadProgressData = { ...data, updatedAt: Date.now() }
      const nextSession = { ...state.progressBySession, [data.session_id]: entry }
      const nextTarget = { ...state.progressByTarget }
      if (data.target_id) {
        nextTarget[data.target_id] = entry
      }
      return {
        progressBySession: nextSession,
        progressByTarget: nextTarget,
      }
    }),
  removeProgress: (sessionId) =>
    set((state) => {
      const nextSession = { ...state.progressBySession }
      const targetId = nextSession[sessionId]?.target_id
      delete nextSession[sessionId]

      const nextTarget = { ...state.progressByTarget }
      if (targetId && nextTarget[targetId]?.session_id === sessionId) {
        delete nextTarget[targetId]
      }
      for (const [tid, prog] of Object.entries(nextTarget)) {
        if (prog.session_id === sessionId) {
          delete nextTarget[tid]
        }
      }
      return {
        progressBySession: nextSession,
        progressByTarget: nextTarget,
      }
    }),
  clearProgress: () => set({ progressBySession: {}, progressByTarget: {} }),
  purgeExpired: () => {
    const now = Date.now()
    const current = get().progressBySession
    const expiredIds: string[] = []
    const nextSession: Record<string, UploadProgressData> = {}
    const nextTarget = { ...get().progressByTarget }

    for (const [id, item] of Object.entries(current)) {
      if (now - item.updatedAt > 300000) {
        expiredIds.push(id)
        if (item.target_id && nextTarget[item.target_id]?.session_id === id) {
          delete nextTarget[item.target_id]
        }
      } else {
        nextSession[id] = item
      }
    }
    if (expiredIds.length > 0) {
      set({
        progressBySession: nextSession,
        progressByTarget: nextTarget,
      })
    }
    return expiredIds
  },
  touchAll: () =>
    set((state) => {
      const nextSession = { ...state.progressBySession }
      const nextTarget = { ...state.progressByTarget }
      const now = Date.now()
      for (const id of Object.keys(nextSession)) {
        nextSession[id] = { ...nextSession[id], updatedAt: now }
      }
      for (const id of Object.keys(nextTarget)) {
        nextTarget[id] = { ...nextTarget[id], updatedAt: now }
      }
      return {
        progressBySession: nextSession,
        progressByTarget: nextTarget,
      }
    }),
}))
