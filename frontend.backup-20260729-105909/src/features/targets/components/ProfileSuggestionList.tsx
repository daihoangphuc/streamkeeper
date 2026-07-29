/**
 * Dropdown list of platform accounts for the "Add a target" form.
 *
 * Platform-agnostic on purpose: it renders whatever `ProfileSuggestion` items the
 * API returns and shows `platform` as a chip, so adding a second platform needs no
 * change here.
 */
import { BadgeCheck, Loader2, Search } from "lucide-react"
import type { ProfileSuggestion } from "@/api/discovery"
import { cn } from "@/lib/utils"

function initials(value: string): string {
  const clean = value.replace(/[^\p{L}\p{N}]+/gu, " ").trim()
  if (!clean) return "?"
  const parts = clean.split(/\s+/)
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : clean.slice(0, 2)).toUpperCase()
}

function formatFollowers(count?: number | null): string | null {
  if (count == null || count <= 0) return null
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1)}K`
  return String(count)
}

function Avatar({ suggestion }: { suggestion: ProfileSuggestion }) {
  const label = suggestion.display_name || suggestion.username
  return (
    <span
      className={cn(
        "relative flex size-10 shrink-0 items-center justify-center rounded-full",
        // The "live ring" wraps the round avatar, the way live platforms show it.
        suggestion.is_live && "ring-2 ring-rose-500 ring-offset-2 ring-offset-background",
      )}
    >
      {suggestion.avatar_url ? (
        <img
          src={suggestion.avatar_url}
          alt=""
          loading="lazy"
          // Platform CDNs reject requests that carry our referrer.
          referrerPolicy="no-referrer"
          className="size-10 rounded-full object-cover"
          onError={(event) => {
            // Fall back to initials instead of a broken-image icon.
            event.currentTarget.style.display = "none"
          }}
        />
      ) : null}
      <span
        aria-hidden
        className="absolute inset-0 -z-10 flex items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground"
      >
        {initials(label)}
      </span>
    </span>
  )
}

export type ProfileSuggestionListProps = {
  suggestions: ProfileSuggestion[]
  activeIndex: number
  isLoading: boolean
  isError: boolean
  /** Query is shorter than the server minimum, so nothing was requested. */
  isTooShort: boolean
  /** Platform adapter has no search capability: hide the dropdown entirely. */
  supported: boolean
  onSelect: (suggestion: ProfileSuggestion) => void
  onActiveIndexChange: (index: number) => void
  listId: string
}

export function ProfileSuggestionList({
  suggestions,
  activeIndex,
  isLoading,
  isError,
  isTooShort,
  supported,
  onSelect,
  onActiveIndexChange,
  listId,
}: ProfileSuggestionListProps) {
  if (!supported || isTooShort) return null

  const showEmpty = !isLoading && !isError && suggestions.length === 0

  return (
    <div className="bg-popover text-popover-foreground absolute top-full right-0 left-0 z-50 mt-1 overflow-hidden rounded-md border shadow-md">
      {isLoading && suggestions.length === 0 ? (
        <p className="text-muted-foreground flex items-center gap-2 px-3 py-3 text-sm">
          <Loader2 className="size-4 animate-spin" /> Searching...
        </p>
      ) : null}

      {isError ? (
        <p className="text-muted-foreground px-3 py-3 text-sm">
          Search is unavailable right now - you can still type the username and add it.
        </p>
      ) : null}

      {showEmpty ? (
        <p className="text-muted-foreground flex items-center gap-2 px-3 py-3 text-sm">
          <Search className="size-4" /> No accounts found. You can still add the username as typed.
        </p>
      ) : null}

      {suggestions.length > 0 ? (
        <ul id={listId} role="listbox" className="max-h-72 overflow-y-auto py-1">
          {suggestions.map((suggestion, index) => {
            const followers = formatFollowers(suggestion.follower_count)
            return (
              <li key={`${suggestion.platform}:${suggestion.username}`}>
                <button
                  type="button"
                  role="option"
                  id={`${listId}-option-${index}`}
                  aria-selected={index === activeIndex}
                  // Keep focus in the input: mousedown would blur it and close the list
                  // before the click lands.
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => onActiveIndexChange(index)}
                  onClick={() => onSelect(suggestion)}
                  className={cn(
                    "flex w-full items-center gap-3 px-3 py-2 text-left transition-colors",
                    index === activeIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
                  )}
                >
                  <Avatar suggestion={suggestion} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium">
                        {suggestion.display_name || suggestion.username}
                      </span>
                      {suggestion.verified ? (
                        <BadgeCheck className="size-3.5 shrink-0 text-sky-500" aria-label="Verified" />
                      ) : null}
                      {suggestion.is_live ? (
                        <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] leading-none font-semibold tracking-wide text-white uppercase">
                          Live
                        </span>
                      ) : null}
                    </span>
                    <span className="text-muted-foreground flex items-center gap-2 text-xs">
                      <span className="truncate">@{suggestion.username}</span>
                      {followers ? <span>{followers} followers</span> : null}
                    </span>
                  </span>
                  <span className="text-muted-foreground shrink-0 rounded-full border px-2 py-0.5 text-[10px] uppercase">
                    {suggestion.platform}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}
