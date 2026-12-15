/**
 * Canonical list of Admin-only route prefixes.
 *
 * Shared by `__root.tsx` (early redirect before lazy admin chunks mount or
 * render "verifying admin" skeletons) and `use-document-title.ts` (prevents
 * tab titles from flashing admin page names for regular users).
 */
export const ADMIN_ONLY_PREFIXES = [
  "/dashboard",
  "/revenue",
  "/nodes",
  "/proxies",
  "/webhooks",
  "/users",
  "/guide",
  "/system",
  "/settings",
] as const;

export function isAdminOnlyPath(pathname: string): boolean {
  const normalized =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return ADMIN_ONLY_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}
