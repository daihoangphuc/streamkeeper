/**
 * Gợi ý giao diện (non-sensitive) lưu ở localStorage giúp trình duyệt mount đúng layout
 * (Sidebar Admin hoặc Header User) + bắn API tải dữ liệu NGAY LẬP TỨC khi Ctrl+Shift+R,
 * không phải chờ tuần tự /bff/session -> /users/me.
 *
 * Bảo mật: KHÔNG lưu bất kỳ token/key/mật khẩu nào ở đây. Toàn bộ quyền truy cập dữ liệu
 * vẫn được bảo vệ ở tầng Backend + Edge BFF HttpOnly cookie.
 */

export type UiBootPlanTier = "free" | "pro" | "studio" | "unlimited" | "expired";

function normalizePlanTier(raw: unknown): UiBootPlanTier {
  if (raw === "pro" || raw === "studio" || raw === "unlimited" || raw === "expired") return raw;
  return "free";
}

export interface UiBootHint {
  authenticated: boolean;
  isAdmin: boolean;
  planTier: UiBootPlanTier;
  billingEnabled?: boolean;
  email?: string;
  name?: string;
  picture?: string;
}

function sanitizeAvatarUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : "";
}

const STORAGE_KEY = "streamkeeper.ui_boot_hint.v1";

let cachedStorageRef: Storage | null = null;
let cachedHint: UiBootHint | null | undefined = undefined;
let storageListenerAttached = false;

function canUseStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

function syncStorageRef(): Storage | null {
  if (!canUseStorage()) {
    cachedStorageRef = null;
    cachedHint = undefined;
    return null;
  }
  if (!storageListenerAttached && typeof window.addEventListener === "function") {
    storageListenerAttached = true;
    window.addEventListener("storage", (e) => {
      if (e.key === STORAGE_KEY || e.key === null) cachedHint = undefined;
    });
  }
  const storage = window.localStorage;
  if (storage !== cachedStorageRef) {
    cachedStorageRef = storage;
    cachedHint = undefined;
  }
  return storage;
}

export function readUiBootHint(): UiBootHint | null {
  const storage = syncStorageRef();
  if (!storage) return null;
  if (cachedHint !== undefined) return cachedHint;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) {
      cachedHint = null;
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<UiBootHint> | null;
    if (!parsed || typeof parsed !== "object" || parsed.authenticated !== true) {
      cachedHint = null;
      return null;
    }
    const planTier: UiBootPlanTier = normalizePlanTier(parsed.planTier);
    const cleanEmail = typeof parsed.email === "string" ? parsed.email.toLowerCase().trim() : "";
    const cleanName = typeof parsed.name === "string" ? parsed.name.trim() : "";
    const cleanPicture = sanitizeAvatarUrl(parsed.picture);
    const billingEnabled =
      typeof parsed.billingEnabled === "boolean" ? parsed.billingEnabled : undefined;
    cachedHint = {
      authenticated: true,
      isAdmin: Boolean(parsed.isAdmin),
      planTier,
      ...(billingEnabled !== undefined ? { billingEnabled } : {}),
      ...(cleanEmail ? { email: cleanEmail } : {}),
      ...(cleanName ? { name: cleanName } : {}),
      ...(cleanPicture ? { picture: cleanPicture } : {}),
    };
    return cachedHint;
  } catch {
    cachedHint = null;
    return null;
  }
}

export function writeUiBootHint(hint: UiBootHint): void {
  const storage = syncStorageRef();
  if (!storage) return;
  try {
    const cleanEmail = typeof hint.email === "string" ? hint.email.toLowerCase().trim() : "";
    const cleanName = typeof hint.name === "string" ? hint.name.trim() : "";
    const cleanPicture = sanitizeAvatarUrl(hint.picture);
    const payload: UiBootHint = {
      authenticated: Boolean(hint.authenticated),
      isAdmin: Boolean(hint.isAdmin),
      planTier: normalizePlanTier(hint.planTier),
      ...(typeof hint.billingEnabled === "boolean" ? { billingEnabled: hint.billingEnabled } : {}),
      ...(cleanEmail ? { email: cleanEmail } : {}),
      ...(cleanName ? { name: cleanName } : {}),
      ...(cleanPicture ? { picture: cleanPicture } : {}),
    };
    cachedHint = payload.authenticated ? payload : null;
    storage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* private mode / quota */
  }
}

export function clearUiBootHint(): void {
  const storage = syncStorageRef();
  cachedHint = null;
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
