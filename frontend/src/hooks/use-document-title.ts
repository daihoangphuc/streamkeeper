import { useMatches } from "@tanstack/react-router";
import { useEffect } from "react";

const DEFAULT_TITLE = "StreamKeeper — broadcast recording console";

/**
 * Syncs `document.title` in SPA mode from the active route's `head().meta`.
 * Avoids duplicate `<title>` elements alongside `index.html`.
 */
export function useDocumentTitle() {
  const matches = useMatches();

  let activeTitle = DEFAULT_TITLE;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const metas = matches[i]?.meta;
    if (!metas) continue;
    for (let j = metas.length - 1; j >= 0; j -= 1) {
      const title = metas[j]?.title;
      if (typeof title === "string" && title.trim()) {
        activeTitle = title;
        break;
      }
    }
    if (activeTitle !== DEFAULT_TITLE) break;
  }

  useEffect(() => {
    if (document.title !== activeTitle) {
      document.title = activeTitle;
    }
  }, [activeTitle]);
}
