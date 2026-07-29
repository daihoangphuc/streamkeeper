/**
 * Theme store (sáng / tối).
 *
 * Trước đây console bị khoá cứng ở dark: `index.html` gắn class="dark" và
 * `styles.css` đặt bảng màu tối thẳng vào `:root`, nên không có cách nào đổi
 * sang sáng. Giờ `:root` là bảng sáng, `.dark` là bảng tối, và module này là
 * nơi duy nhất quyết định class nào đang được gắn.
 *
 * Giá trị lưu ở localStorage để F5 không nhấp nháy; `index.html` có một đoạn
 * script nhỏ đọc đúng key này trước khi React mount.
 */

export type Theme = "light" | "dark";

const STORAGE_KEY = "streamkeeper.theme";

type Listener = () => void;
const listeners = new Set<Listener>();

function isBrowser() {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

function prefersDark(): boolean {
  if (!isBrowser() || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function read(): Theme {
  if (!isBrowser()) return "dark";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "light" || raw === "dark") return raw;
  } catch {
    /* private mode */
  }
  return prefersDark() ? "dark" : "light";
}

let current: Theme | null = null;

function apply(theme: Theme) {
  if (!isBrowser()) return;
  const root = document.documentElement;
  root.classList.toggle("dark", theme === "dark");
  document.body?.classList.toggle("dark", theme === "dark");
  root.style.colorScheme = theme;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute("content", theme);
}

export function getTheme(): Theme {
  if (current === null) {
    current = read();
    apply(current);
  }
  return current;
}

export function setTheme(theme: Theme) {
  current = theme;
  if (isBrowser()) {
    try {
      window.localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      /* ignore */
    }
  }
  apply(theme);
  listeners.forEach((l) => l());
}

export function toggleTheme(): Theme {
  const next: Theme = getTheme() === "dark" ? "light" : "dark";
  setTheme(next);
  return next;
}

export function subscribeTheme(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

if (isBrowser()) {
  // Đồng bộ giữa các tab.
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return;
    current = read();
    apply(current);
    listeners.forEach((l) => l());
  });
}

export const themeStore = {
  subscribe: subscribeTheme,
  getSnapshot: getTheme,
  getServerSnapshot: (): Theme => "dark",
};
