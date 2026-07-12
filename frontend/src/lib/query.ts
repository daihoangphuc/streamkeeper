import type { Query } from "@tanstack/react-query"

// Orval keys queries by request path, so we match by path substring rather than
// guessing the exact generated key tuple. Used for cross-cutting invalidation.
export function pathPredicate(needle: string) {
  return (query: Query) =>
    query.queryKey.some((part) => typeof part === "string" && part.includes(needle))
}
