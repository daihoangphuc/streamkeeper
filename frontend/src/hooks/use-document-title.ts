import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";

import { isAdminOnlyPath } from "@/lib/admin-routes";
import { useLang, type Lang } from "@/lib/i18n";

const DEFAULT_TITLE = "StreamKeeper — Ghi hình livestream tự động 24/7";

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
  lang: Lang,
  isAdmin: boolean,
): string | null {
  const vi = lang === "vi";
  const normalized =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (!isAdmin && isAdminOnlyPath(normalized)) {
    return "StreamKeeper";
  }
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
  if (normalized === "/discovery") {
    return vi ? "Khám phá — StreamKeeper" : "Discovery — StreamKeeper";
  }
  if (normalized === "/targets") {
    if (isAdmin) return "Targets — StreamKeeper";
    return vi ? "Kênh theo dõi — StreamKeeper" : "Channels — StreamKeeper";
  }
  if (normalized.startsWith("/targets/")) {
    if (isAdmin) return "Target — StreamKeeper";
    return vi ? "Chi tiết kênh — StreamKeeper" : "Channel — StreamKeeper";
  }
  if (normalized === "/recordings") {
    return vi ? "Bản ghi — StreamKeeper" : "Recordings — StreamKeeper";
  }
  if (normalized.startsWith("/recordings/")) {
    return vi ? "Xem bản ghi — StreamKeeper" : "Recording — StreamKeeper";
  }
  return null;
}

/**
 * Syncs `document.title` in SPA mode from the active route's `head().meta`,
 * localizes public/user workspace titles, and suppresses Admin titles for regular users.
 */
export function useDocumentTitle(options?: { isAdmin?: boolean }) {
  const isAdmin = Boolean(options?.isAdmin);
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
    const nextTitle =
      localizeRouteTitle(pathname, searchStr, lang, isAdmin) ?? fallbackTitle;
    if (document.title !== nextTitle) {
      document.title = nextTitle;
    }
  }, [isAdmin, lang, routeTitleInfo]);
}
