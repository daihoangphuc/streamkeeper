import { getApiKey, useAuthStore } from "@/store/auth"

/*
 * Orval custom mutator. Every generated hook routes through customInstance, so
 * this is the single place that injects the bearer key, builds query strings,
 * and normalizes errors into an ApiError. Never hand-write fetch calls elsewhere.
 */

// Keep requests relative so the Vite dev proxy and production same-origin proxy
// both work without relying on Vite-only env access in this file.
export const API_BASE = ""

export interface RequestConfig {
  url: string
  method: string
  params?: Record<string, unknown>
  data?: unknown
  headers?: Record<string, string>
  signal?: AbortSignal
  responseType?: string
}

export class ApiError extends Error {
  status: number
  detail: string
  body: unknown
  constructor(status: number, detail: string, body: unknown) {
    super(detail)
    this.name = "ApiError"
    this.status = status
    this.detail = detail
    this.body = body
  }
}

function buildQuery(params?: Record<string, unknown>): string {
  if (!params) return ""
  const usp = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue
    if (Array.isArray(value)) {
      value.forEach((v) => usp.append(key, String(v)))
    } else {
      usp.append(key, String(value))
    }
  }
  const qs = usp.toString()
  return qs ? `?${qs}` : ""
}

export const customInstance = async <T>(config: RequestConfig): Promise<T> => {
  const { url, method, params, data, headers, signal } = config
  const apiKey = getApiKey()

  const finalHeaders: Record<string, string> = { Accept: "application/json", ...headers }
  if (apiKey) finalHeaders.Authorization = `Bearer ${apiKey}`

  let payload: BodyInit | undefined
  if (data !== undefined && data !== null) {
    if (data instanceof FormData || data instanceof Blob || typeof data === "string") {
      payload = data as BodyInit
    } else {
      finalHeaders["Content-Type"] = "application/json"
      payload = JSON.stringify(data)
    }
  }

  let res: Response
  try {
    res = await fetch(`${API_BASE}${url}${buildQuery(params)}`, {
      method: method.toUpperCase(),
      headers: finalHeaders,
      body: payload,
      signal,
    })
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw err
    throw new ApiError(0, "Network error \u2014 is the backend reachable?", err)
  }

  if (res.status === 401) {
    // Credential rejected -> drop it so the route guard sends us to /login.
    useAuthStore.getState().clear()
  }

  const contentType = res.headers.get("content-type") ?? ""
  const isJson = contentType.includes("application/json")
  const parsed = isJson ? await res.json().catch(() => null) : await res.text().catch(() => null)

  if (!res.ok) {
    const detail =
      (isJson && parsed && typeof parsed === "object" && "detail" in parsed
        ? String((parsed as { detail: unknown }).detail)
        : null) || `${res.status} ${res.statusText}`
    throw new ApiError(res.status, detail, parsed)
  }

  return parsed as T
}

export default customInstance

export type ErrorType<_Error = unknown> = ApiError
export type BodyType<BodyData> = BodyData
