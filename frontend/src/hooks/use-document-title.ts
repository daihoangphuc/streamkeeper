import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";

import { isAdminOnlyPath } from "@/lib/admin-routes";
import { type I18nKey, useT } from "@/lib/i18n";

const DEFAULT_TITLE = "StreamKeeper — 24/7 Automated Livestream Archiving";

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

function localizeRouteTitle(
  pathname: string,
  searchStr: string,
  tr: (key: I18nKey) => string,
  isAdmin: boolean,
): string | null {
  const normalized =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (!isAdmin && isAdminOnlyPath(normalized)) {
    return "StreamKeeper";
  }
  if (normalized === "/") return tr("title.home");
  if (normalized === "/pricing") return tr("title.pricing");
  if (normalized === "/privacy") return tr("title.privacy");
  if (normalized === "/terms") return tr("title.terms");
  if (normalized === "/login") {
    const isRegister = new URLSearchParams(searchStr).get("mode") === "register";
    return isRegister ? tr("title.register") : tr("title.login");
  }
  if (normalized === "/discovery") return tr("title.discovery");
  if (normalized === "/targets") {
    if (isAdmin) return "Targets — StreamKeeper";
    return tr("title.channels");
  }
  if (normalized.startsWith("/targets/")) {
    if (isAdmin) return "Target — StreamKeeper";
    return tr("title.channelDetail");
  }
  if (normalized === "/recordings") return tr("title.recordings");
  if (normalized.startsWith("/recordings/")) return tr("title.recordingDetail");
  return null;
}

/**
 * Syncs `document.title` in SPA mode from the active route's `head().meta`,
 * localizes public/user workspace titles into all 12 languages, and suppresses
 * Admin titles for regular users.
 */
export function useDocumentTitle(options?: { isAdmin?: boolean }) {
  const isAdmin = Boolean(options?.isAdmin);
  const tr = useT();
  const routeTitleInfo = useRouterState({
    select: (s) =>
      `${s.location.pathname}\0${s.location.searchStr}\0${resolveTitleFromMatches(
        s.matches as ReadonlyArray<{ meta?: ReadonlyArray<Record<string, unknown> | undefined> }>,
      )}`,
  });

  useEffect(() => {
    const [pathname = "/", searchStr = "", fallbackTitle = DEFAULT_TITLE] =
      routeTitleInfo.split("\0");
    const nextTitle = localizeRouteTitle(pathname, searchStr, tr, isAdmin) ?? fallbackTitle;
    if (document.title !== nextTitle) {
      document.title = nextTitle;
    }
  }, [isAdmin, tr, routeTitleInfo]);
}
