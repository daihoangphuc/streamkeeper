import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";

const DEFAULT_TITLE = "StreamKeeper — broadcast recording console";

function resolveTitleFromMatches(
  matches: ReadonlyArray<{ meta?: ReadonlyArray<Record<string, unknown> | undefined> }>,
): string {
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const metas = matches[i]?.meta;
    if (!metas) continue;
    for (let j = metas.length - 1; j >= 0; j -= 1) {
      const title = metas[j]?.title;
      if (typeof title === "string" && title.trim()) {
        return title;
      }
    }
  }
  return DEFAULT_TITLE;
}

/**
 * Syncs `document.title` in SPA mode from the active route's `head().meta`.
 * Subscribes only to the resolved primitive title string so search/loader updates
 * do not re-render RootContent.
 */
export function useDocumentTitle() {
  const activeTitle = useRouterState({
    select: (s) =>
      resolveTitleFromMatches(
        s.matches as ReadonlyArray<{ meta?: ReadonlyArray<Record<string, unknown> | undefined> }>,
      ),
  });

  useEffect(() => {
    if (document.title !== activeTitle) {
      document.title = activeTitle;
    }
  }, [activeTitle]);
}
