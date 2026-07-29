import { describe, it, expect, beforeEach } from "vitest"
import { useExportProgressStore } from "./exportProgress"

describe("exportProgressStore", () => {
  beforeEach(() => {
    useExportProgressStore.getState().clearExportProgress()
  })

  it("setExportProgress should save record and set updatedAt", () => {
    const store = useExportProgressStore.getState()
    const nowBefore = Date.now()
    store.setExportProgress({
      jobId: "job-1",
      recordingId: "rec-1",
      state: "running",
      percent: 50,
      queuePosition: 0,
      error: null,
    })
    const record = useExportProgressStore.getState().progressByRecording["rec-1"]
    expect(record).toBeDefined()
    expect(record.jobId).toBe("job-1")
    expect(record.recordingId).toBe("rec-1")
    expect(record.state).toBe("running")
    expect(record.percent).toBe(50)
    expect(record.queuePosition).toBe(0)
    expect(record.error).toBeNull()
    expect(record.updatedAt).toBeGreaterThanOrEqual(nowBefore)
    expect(record.updatedAt).toBeLessThanOrEqual(Date.now())
  })

  it("removeExportProgress should remove specific id and keep others", () => {
    const store = useExportProgressStore.getState()
    store.setExportProgress({
      jobId: "job-1",
      recordingId: "rec-1",
      state: "running",
      percent: 50,
      queuePosition: 0,
      error: null,
    })
    store.setExportProgress({
      jobId: "job-2",
      recordingId: "rec-2",
      state: "queued",
      percent: 0,
      queuePosition: 1,
      error: null,
    })

    store.removeExportProgress("rec-1")
    const progress = useExportProgressStore.getState().progressByRecording
    expect(progress["rec-1"]).toBeUndefined()
    expect(progress["rec-2"]).toBeDefined()
  })

  it("purgeExpired should not delete fresh records", () => {
    const store = useExportProgressStore.getState()
    store.setExportProgress({
      jobId: "job-1",
      recordingId: "rec-1",
      state: "running",
      percent: 50,
      queuePosition: 0,
      error: null,
    })
    const expired = store.purgeExpired()
    expect(expired).toEqual([])
    expect(useExportProgressStore.getState().progressByRecording["rec-1"]).toBeDefined()
  })

  it("purgeExpired should delete expired records and keep fresh ones", () => {
    const store = useExportProgressStore.getState()
    const now = Date.now()
    useExportProgressStore.setState({
      progressByRecording: {
        "rec-1": {
          jobId: "job-1",
          recordingId: "rec-1",
          state: "running",
          percent: 50,
          queuePosition: 0,
          error: null,
          updatedAt: now - 300001,
        },
        "rec-2": {
          jobId: "job-2",
          recordingId: "rec-2",
          state: "queued",
          percent: 0,
          queuePosition: 1,
          error: null,
          updatedAt: now - 100000,
        },
      },
    })

    const expired = store.purgeExpired()
    expect(expired).toEqual(["rec-1"])
    const progress = useExportProgressStore.getState().progressByRecording
    expect(progress["rec-1"]).toBeUndefined()
    expect(progress["rec-2"]).toBeDefined()
  })

  it("touchAll should refresh updatedAt of all records", () => {
    const store = useExportProgressStore.getState()
    const now = Date.now()
    useExportProgressStore.setState({
      progressByRecording: {
        "rec-1": {
          jobId: "job-1",
          recordingId: "rec-1",
          state: "running",
          percent: 50,
          queuePosition: 0,
          error: null,
          updatedAt: now - 300001,
        },
      },
    })

    store.touchAll()
    const expired = store.purgeExpired()
    expect(expired).toEqual([])
    expect(useExportProgressStore.getState().progressByRecording["rec-1"]).toBeDefined()
  })

  it("markOwnedJob should add a jobId to owned list", () => {
    const store = useExportProgressStore.getState()
    expect(store.isOwnedJob("job-1")).toBe(false)
    store.markOwnedJob("job-1")
    expect(store.isOwnedJob("job-1")).toBe(true)
  })

  it("markOwnedJob should avoid duplicates", () => {
    const store = useExportProgressStore.getState()
    store.markOwnedJob("job-1")
    store.markOwnedJob("job-1")
    expect(useExportProgressStore.getState().ownedJobIds).toEqual(["job-1"])
  })

  it("unmarkOwnedJob should remove a jobId from owned list", () => {
    const store = useExportProgressStore.getState()
    store.markOwnedJob("job-1")
    expect(store.isOwnedJob("job-1")).toBe(true)
    store.unmarkOwnedJob("job-1")
    expect(store.isOwnedJob("job-1")).toBe(false)
  })
})
