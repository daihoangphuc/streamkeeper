export function extractApiErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === "object" && err !== null) {
    const maybe = err as { response?: { data?: { detail?: unknown } }; message?: unknown }
    const detail = maybe.response?.data?.detail
    if (typeof detail === "string" && detail.length > 0) return detail
    if (typeof maybe.message === "string" && maybe.message.length > 0) return maybe.message
  }
  return fallback
}
