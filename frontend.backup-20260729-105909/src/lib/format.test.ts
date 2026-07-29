import { describe, expect, it } from "vitest"
import { formatBytes, formatDuration } from "./format"

// Pure-utility tests -- run without API codegen.
describe("formatBytes", () => {
  it("formats null as em dash", () => expect(formatBytes(null)).toBe("\u2014"))
  it("formats bytes", () => expect(formatBytes(0)).toBe("0 B"))
  it("formats kilobytes", () => expect(formatBytes(1024)).toBe("1 KB"))
  it("formats megabytes", () => expect(formatBytes(1024 * 1024 * 5)).toBe("5 MB"))
})

describe("formatDuration", () => {
  it("formats null as em dash", () => expect(formatDuration(null)).toBe("\u2014"))
  it("formats seconds", () => expect(formatDuration(45)).toBe("0:45"))
  it("formats minutes and seconds", () => expect(formatDuration(125)).toBe("2:05"))
  it("formats hours", () => expect(formatDuration(3661)).toBe("1:01:01"))
})
