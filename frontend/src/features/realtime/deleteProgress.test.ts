import { describe, it, expect, beforeEach } from "vitest"
import { useDeleteProgressStore } from "./deleteProgress"

describe("deleteProgressStore", () => {
  beforeEach(() => {
    useDeleteProgressStore.getState().clearDeleteProgress()
  })

  it("setDeleteProgress should save record and set updatedAt", () => {
    const store = useDeleteProgressStore.getState()
    const nowBefore = Date.now()
    store.setDeleteProgress({
      recording_id: "rec-1",
      done: 5,
      total: 10,
      percent: 50,
      state: "deleting",
    })
    const record = useDeleteProgressStore.getState().progressByRecording["rec-1"]
    expect(record).toBeDefined()
    expect(record.recording_id).toBe("rec-1")
    expect(record.done).toBe(5)
    expect(record.total).toBe(10)
    expect(record.percent).toBe(50)
    expect(record.state).toBe("deleting")
    expect(record.updatedAt).toBeGreaterThanOrEqual(nowBefore)
    expect(record.updatedAt).toBeLessThanOrEqual(Date.now())
  })

  it("removeDeleteProgress should remove specific id and keep others", () => {
    const store = useDeleteProgressStore.getState()
    store.setDeleteProgress({
      recording_id: "rec-1",
      done: 1,
      total: 2,
      percent: 50,
      state: "deleting",
    })
    store.setDeleteProgress({
      recording_id: "rec-2",
      done: 2,
      total: 2,
      percent: 100,
      state: "deleting",
    })

    store.removeDeleteProgress("rec-1")
    const progress = useDeleteProgressStore.getState().progressByRecording
    expect(progress["rec-1"]).toBeUndefined()
    expect(progress["rec-2"]).toBeDefined()
  })

  it("purgeExpired should not delete fresh records", () => {
    const store = useDeleteProgressStore.getState()
    store.setDeleteProgress({
      recording_id: "rec-1",
      done: 1,
      total: 2,
      percent: 50,
      state: "deleting",
    })
    const expired = store.purgeExpired()
    expect(expired).toEqual([])
    expect(useDeleteProgressStore.getState().progressByRecording["rec-1"]).toBeDefined()
  })

  it("purgeExpired should delete expired records and keep fresh ones", () => {
    const store = useDeleteProgressStore.getState()
    store.setDeleteProgress({
      recording_id: "rec-1",
      done: 1,
      total: 2,
      percent: 50,
      state: "deleting",
    })
    store.setDeleteProgress({
      recording_id: "rec-2",
      done: 2,
      total: 2,
      percent: 100,
      state: "deleting",
    })

    const now = Date.now()
    useDeleteProgressStore.setState({
      progressByRecording: {
        "rec-1": {
          recording_id: "rec-1",
          done: 1,
          total: 2,
          percent: 50,
          state: "deleting",
          updatedAt: now - 300001,
        },
        "rec-2": {
          recording_id: "rec-2",
          done: 2,
          total: 2,
          percent: 100,
          state: "deleting",
          updatedAt: now - 100000,
        },
      },
    })

    const expired = store.purgeExpired()
    expect(expired).toEqual(["rec-1"])
    const progress = useDeleteProgressStore.getState().progressByRecording
    expect(progress["rec-1"]).toBeUndefined()
    expect(progress["rec-2"]).toBeDefined()
  })

  it("touchAll should refresh updatedAt of all records", () => {
    const store = useDeleteProgressStore.getState()
    store.setDeleteProgress({
      recording_id: "rec-1",
      done: 1,
      total: 2,
      percent: 50,
      state: "deleting",
    })

    const now = Date.now()
    useDeleteProgressStore.setState({
      progressByRecording: {
        "rec-1": {
          recording_id: "rec-1",
          done: 1,
          total: 2,
          percent: 50,
          state: "deleting",
          updatedAt: now - 300001,
        },
      },
    })

    store.touchAll()
    const expired = store.purgeExpired()
    expect(expired).toEqual([])
    expect(useDeleteProgressStore.getState().progressByRecording["rec-1"]).toBeDefined()
  })
})
