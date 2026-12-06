import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";

import { useLang, type Lang } from "@/lib/i18n";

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

function localizePublicRouteTitle(pathname: string, searchStr: string, lang: Lang): string | null {
  const vi = lang === "vi";
  const normalized =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (normalized === "/") {
    return vi
      ? "StreamKeeper — Ghi hình livestream tự động 24/7"
      : "StreamKeeper — 24/7 Automated Livestream Archiving";
  }
  if (normalized === "/pricing") {
    return vi ? "Bảng giá — StreamKeeper" : "Pricing — StreamKeeper";
  }
  if (normalized === "/privacy") {
    return vi ? "Chính sách bảo mật — StreamKeeper" : "Privacy Policy — StreamKeeper";
  }
  if (normalized === "/terms") {
    return vi ? "Điều khoản dịch vụ — StreamKeeper" : "Terms of Service — StreamKeeper";
  }
  if (normalized === "/login") {
    const isRegister = new URLSearchParams(searchStr).get("mode") === "register";
    if (isRegister) {
      return vi ? "Tạo tài khoản — StreamKeeper" : "Create account — StreamKeeper";
    }
    return vi ? "Đăng nhập — StreamKeeper" : "Sign in — StreamKeeper";
  }
  return null;
}

/**
 * Syncs `document.title` in SPA mode from the active route's `head().meta`
 * and keeps public/auth route titles aligned with the active UI language.
 */
export function useDocumentTitle() {
  const lang = useLang();
  const routeTitleInfo = useRouterState({
    select: (s) =>
      `${s.location.pathname}\0${s.location.searchStr}\0${resolveTitleFromMatches(
        s.matches as ReadonlyArray<{ meta?: ReadonlyArray<Record<string, unknown> | undefined> }>,
      )}`,
  });

  useEffect(() => {
    const [pathname = "/", searchStr = "", fallbackTitle = DEFAULT_TITLE] =
      routeTitleInfo.split("\0");
    const nextTitle = localizePublicRouteTitle(pathname, searchStr, lang) ?? fallbackTitle;
    if (document.title !== nextTitle) {
      document.title = nextTitle;
    }
  }, [lang, routeTitleInfo]);
}
