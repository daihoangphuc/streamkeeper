import { describe, it, expect, beforeEach } from "vitest"
import { useUploadProgressStore } from "./uploadProgress"

describe("uploadProgressStore", () => {
  beforeEach(() => {
    useUploadProgressStore.getState().clearProgress()
  })

  it("setProgress should save record and set updatedAt", () => {
    const store = useUploadProgressStore.getState()
    const nowBefore = Date.now()
    store.setProgress({
      session_id: "sess-1",
      target_id: "target-1",
      phase: "uploading",
      done: 2,
      total: 10,
      bytes_done: 2000,
      bytes_total: 10000,
      percent: 20,
      eta_seconds: 40,
    })
    const record = useUploadProgressStore.getState().progressBySession["sess-1"]
    expect(record).toBeDefined()
    expect(record.session_id).toBe("sess-1")
    expect(record.target_id).toBe("target-1")
    expect(record.phase).toBe("uploading")
    expect(record.percent).toBe(20)
    expect(record.updatedAt).toBeGreaterThanOrEqual(nowBefore)
    expect(record.updatedAt).toBeLessThanOrEqual(Date.now())

    const recordTarget = useUploadProgressStore.getState().progressByTarget["target-1"]
    expect(recordTarget).toBeDefined()
    expect(recordTarget.session_id).toBe("sess-1")
  })

  it("removeProgress should remove specific id and keep others", () => {
    const store = useUploadProgressStore.getState()
    store.setProgress({
      session_id: "sess-1",
      target_id: "target-1",
      phase: "uploading",
      done: 2,
      total: 10,
      bytes_done: 2000,
      bytes_total: 10000,
      percent: 20,
      eta_seconds: 40,
    })
    store.setProgress({
      session_id: "sess-2",
      target_id: "target-2",
      phase: "uploading",
      done: 5,
      total: 10,
      bytes_done: 5000,
      bytes_total: 10000,
      percent: 50,
      eta_seconds: 20,
    })

    store.removeProgress("sess-1")
    const progress = useUploadProgressStore.getState().progressBySession
    expect(progress["sess-1"]).toBeUndefined()
    expect(progress["sess-2"]).toBeDefined()

    const targetProgress = useUploadProgressStore.getState().progressByTarget
    expect(targetProgress["target-1"]).toBeUndefined()
    expect(targetProgress["target-2"]).toBeDefined()
  })

  it("purgeExpired should delete expired records and keep fresh ones", () => {
    const store = useUploadProgressStore.getState()
    const now = Date.now()
    useUploadProgressStore.setState({
      progressBySession: {
        "sess-1": {
          session_id: "sess-1",
          target_id: "target-1",
          phase: "uploading",
          done: 2,
          total: 10,
          bytes_done: 2000,
          bytes_total: 10000,
          percent: 20,
          eta_seconds: 40,
          updatedAt: now - 300001,
        },
        "sess-2": {
          session_id: "sess-2",
          target_id: "target-2",
          phase: "uploading",
          done: 5,
          total: 10,
          bytes_done: 5000,
          bytes_total: 10000,
          percent: 50,
          eta_seconds: 20,
          updatedAt: now - 100000,
        },
      },
      progressByTarget: {
        "target-1": {
          session_id: "sess-1",
          target_id: "target-1",
          phase: "uploading",
          done: 2,
          total: 10,
          bytes_done: 2000,
          bytes_total: 10000,
          percent: 20,
          eta_seconds: 40,
          updatedAt: now - 300001,
        },
        "target-2": {
          session_id: "sess-2",
          target_id: "target-2",
          phase: "uploading",
          done: 5,
          total: 10,
          bytes_done: 5000,
          bytes_total: 10000,
          percent: 50,
          eta_seconds: 20,
          updatedAt: now - 100000,
        },
      },
    })

    const expired = store.purgeExpired()
    expect(expired).toEqual(["sess-1"])
    const progress = useUploadProgressStore.getState().progressBySession
    expect(progress["sess-1"]).toBeUndefined()
    expect(progress["sess-2"]).toBeDefined()

    const targetProgress = useUploadProgressStore.getState().progressByTarget
    expect(targetProgress["target-1"]).toBeUndefined()
    expect(targetProgress["target-2"]).toBeDefined()
  })

  it("touchAll should refresh updatedAt of all records", () => {
    const store = useUploadProgressStore.getState()
    const now = Date.now()
    useUploadProgressStore.setState({
      progressBySession: {
        "sess-1": {
          session_id: "sess-1",
          target_id: "target-1",
          phase: "uploading",
          done: 2,
          total: 10,
          bytes_done: 2000,
          bytes_total: 10000,
          percent: 20,
          eta_seconds: 40,
          updatedAt: now - 300001,
        },
      },
    })

    store.touchAll()
    const expired = store.purgeExpired()
    expect(expired).toEqual([])
    expect(useUploadProgressStore.getState().progressBySession["sess-1"]).toBeDefined()
  })
})
