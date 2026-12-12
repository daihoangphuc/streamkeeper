import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";

import { isAdminOnlyPath } from "@/lib/admin-routes";
import { type I18nKey, type Lang, useLang, useT } from "@/lib/i18n";
import { getSeoLocaleByLang, resolveSeoLandingPath } from "@/lib/seo-locales";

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

function setMetaTag(attr: "name" | "property", key: string, content: string): void {
  const el = document.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (el && el.getAttribute("content") !== content) {
    el.setAttribute("content", content);
  }
}

function setCanonicalHref(href: string): void {
  let link = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "canonical";
    document.head.appendChild(link);
  }
  if (link.href !== href) {
    link.href = href;
  }
}

function localizeRouteTitle(
  pathname: string,
  searchStr: string,
  tr: (key: I18nKey) => string,
  lang: Lang,
  isAdmin: boolean,
): { title: string; description?: string; canonicalPath?: string } | null {
  const normalized =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (!isAdmin && isAdminOnlyPath(normalized)) {
    return { title: "StreamKeeper" };
  }
  const seoLanding = resolveSeoLandingPath(normalized);
  if (seoLanding) {
    const activeSeo = seoLanding.path === "/" ? getSeoLocaleByLang(lang) : seoLanding;
    return {
      title: activeSeo.title,
      description: activeSeo.description,
      canonicalPath: seoLanding.path,
    };
  }
  if (normalized === "/pricing") return { title: tr("title.pricing") };
  if (normalized === "/privacy") return { title: tr("title.privacy"), canonicalPath: "/privacy" };
  if (normalized === "/terms") return { title: tr("title.terms"), canonicalPath: "/terms" };
  if (normalized === "/login") {
    const isRegister = new URLSearchParams(searchStr).get("mode") === "register";
    return { title: isRegister ? tr("title.register") : tr("title.login") };
  }
  if (normalized === "/discovery") return { title: tr("title.discovery") };
  if (normalized === "/targets") {
    if (isAdmin) return { title: "Targets — StreamKeeper" };
    return { title: tr("title.channels") };
  }
  if (normalized.startsWith("/targets/")) {
    if (isAdmin) return { title: "Target — StreamKeeper" };
    return { title: tr("title.channelDetail") };
  }
  if (normalized === "/recordings") return { title: tr("title.recordings") };
  if (normalized.startsWith("/recordings/")) return { title: tr("title.recordingDetail") };
  return null;
}

/**
 * Syncs `document.title` and core SEO head metadata in SPA mode across all 11
 * international languages, while suppressing Admin titles for regular users.
 */
export function useDocumentTitle(options?: { isAdmin?: boolean }) {
  const isAdmin = Boolean(options?.isAdmin);
  const lang = useLang();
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
    const localized = localizeRouteTitle(pathname, searchStr, tr, lang, isAdmin);
    const nextTitle = localized?.title ?? fallbackTitle;
    if (document.title !== nextTitle) {
      document.title = nextTitle;
    }
    if (localized?.description) {
      setMetaTag("name", "description", localized.description);
      setMetaTag("property", "og:title", nextTitle);
      setMetaTag("property", "og:description", localized.description);
    }
    if (localized?.canonicalPath && typeof window !== "undefined") {
      setCanonicalHref(`${window.location.origin}${localized.canonicalPath}`);
    }
  }, [isAdmin, lang, tr, routeTitleInfo]);
}
