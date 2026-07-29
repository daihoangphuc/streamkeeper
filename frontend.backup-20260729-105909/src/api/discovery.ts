/**
 * Typeahead profile search for the "Add a target" form.
 *
 * Hand-written on purpose: `orval` runs with `clean: true`, so anything inside
 * `src/api/generated` is wiped on the next `npm run generate:api`. This file lives
 * outside that folder and only reuses the generated `customInstance` (auth header,
 * 401 handling, ApiError), so it stays valid across regenerations.
 */
import { useQuery } from "@tanstack/react-query"
import { customInstance } from "@/api/client"

export type ProfileSuggestion = {
  /** Platform code, e.g. "tiktok". Submitted straight back to POST /targets. */
  platform: string
  username: string
  display_name?: string | null
  avatar_url?: string | null
  follower_count?: number | null
  is_live: boolean
  room_id?: string | null
  profile_url?: string | null
  verified: boolean
}

export type ProfileSearchResult = {
  query: string
  platform: string
  /** false => this platform's adapter cannot search; fall back to manual entry. */
  supported: boolean
  cached: boolean
  results: ProfileSuggestion[]
}

export const DISCOVERY_MIN_QUERY_LENGTH = 2
const DISCOVERY_PATH = "/api/v1/discovery/search"

/** Normalizes what the user typed: handles, @handles and pasted profile URLs. */
export function normalizeHandle(input: string): string {
  const raw = (input ?? "").trim()
  if (!raw) return ""
  const fromUrl = raw.match(/^(?:https?:\/\/)?(?:[\w.-]+)\/@?([\w.-]+)/i)
  const value = fromUrl ? fromUrl[1] : raw
  return value.replace(/^@+/, "").trim()
}

export function searchProfiles(
  params: { platform: string; q: string; limit?: number },
  signal?: AbortSignal,
) {
  return customInstance<ProfileSearchResult>({
    url: DISCOVERY_PATH,
    method: "GET",
    params,
    signal,
  })
}

/**
 * Suggestions for `query` on `platform`.
 *
 * The debounce lives in the caller (the input), while this hook handles caching
 * and request cancellation: React Query dedupes identical keys and passes an
 * AbortSignal, so stale keystrokes are cancelled instead of racing.
 */
export function useSearchProfiles(
  platform: string,
  query: string,
  options?: { enabled?: boolean; limit?: number },
) {
  const q = normalizeHandle(query)
  const enabled = (options?.enabled ?? true) && q.length >= DISCOVERY_MIN_QUERY_LENGTH

  return useQuery({
    queryKey: [DISCOVERY_PATH, platform, q, options?.limit ?? null],
    queryFn: ({ signal }) => searchProfiles({ platform, q, limit: options?.limit }, signal),
    enabled,
    // Matches the server-side cache window, so retyping the same handle within a
    // session costs nothing.
    staleTime: 45_000,
    gcTime: 5 * 60_000,
    // A failed lookup must never spam a third-party platform; the user can always
    // just type the handle.
    retry: false,
    // Keep the previous list on screen while the next one loads: avoids the
    // dropdown flickering empty on every keystroke.
    placeholderData: (previous) => previous,
  })
}
