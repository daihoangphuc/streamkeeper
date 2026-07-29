import { describe, it, expect } from "vitest"
import { extractApiErrorMessage } from "./errors"

describe("extractApiErrorMessage", () => {
  it("should extract detail from response.data.detail", () => {
    const err = {
      response: {
        data: {
          detail: "This is a detailed API error message",
        },
      },
    }
    expect(extractApiErrorMessage(err, "Fallback error")).toBe("This is a detailed API error message")
  })

  it("should extract message from err.message when detail is missing", () => {
    const err = {
      message: "Generic error message",
    }
    expect(extractApiErrorMessage(err, "Fallback error")).toBe("Generic error message")
  })

  it("should return fallback when err is null", () => {
    expect(extractApiErrorMessage(null, "Fallback error")).toBe("Fallback error")
  })

  it("should return fallback when err is a string", () => {
    expect(extractApiErrorMessage("Just a string error", "Fallback error")).toBe("Fallback error")
  })
})
