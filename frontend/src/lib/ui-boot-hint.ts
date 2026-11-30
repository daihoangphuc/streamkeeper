/**
 * Gợi ý giao diện (non-sensitive) lưu ở localStorage giúp trình duyệt mount đúng layout
 * (Sidebar Admin hoặc Header User) + bắn API tải dữ liệu NGAY LẬP TỨC khi Ctrl+Shift+R,
 * không phải chờ tuần tự /bff/session -> /users/me.
 *
 * Bảo mật: KHÔNG lưu bất kỳ token/key/mật khẩu nào ở đây. Toàn bộ quyền truy cập dữ liệu
 * vẫn được bảo vệ ở tầng Backend + Edge BFF HttpOnly cookie.
 */

export type UiBootPlanTier = "free" | "pro" | "unlimited";

export interface UiBootHint {
  authenticated: boolean;
  isAdmin: boolean;
  planTier: UiBootPlanTier;
  email?: string;
}

const STORAGE_KEY = "streamkeeper.ui_boot_hint.v1";

function canUseStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

export function readUiBootHint(): UiBootHint | null {
  if (!canUseStorage()) return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UiBootHint> | null;
    if (!parsed || typeof parsed !== "object" || parsed.authenticated !== true) {
      return null;
    }
    const planTier: UiBootPlanTier =
      parsed.planTier === "pro" || parsed.planTier === "unlimited" ? parsed.planTier : "free";
    return {
      authenticated: true,
      isAdmin: Boolean(parsed.isAdmin),
      planTier,
      email: typeof parsed.email === "string" ? parsed.email.toLowerCase().trim() : undefined,
    };
  } catch {
    return null;
  }
}

export function writeUiBootHint(hint: UiBootHint): void {
  if (!canUseStorage()) return;
  try {
    const payload: UiBootHint = {
      authenticated: Boolean(hint.authenticated),
      isAdmin: Boolean(hint.isAdmin),
      planTier: hint.planTier === "pro" || hint.planTier === "unlimited" ? hint.planTier : "free",
      ...(hint.email ? { email: hint.email.toLowerCase().trim() } : {}),
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* private mode / quota */
  }
}

export function clearUiBootHint(): void {
  if (!canUseStorage()) return;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
