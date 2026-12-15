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

let persistTimer: number | null = null;

function syncMeta(theme: Theme) {
  if (!isBrowser()) return;
  const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
  if (colorSchemeMeta) colorSchemeMeta.setAttribute("content", theme);
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  if (themeColorMeta) {
    themeColorMeta.setAttribute("content", theme === "dark" ? "#06080d" : "#f4f6f8");
  }
}

function apply(theme: Theme, deferMeta = false) {
  if (!isBrowser()) return;
  document.documentElement.classList.toggle("dark", theme === "dark");
  if (!deferMeta) {
    syncMeta(theme);
  }
}

if (isBrowser()) {
  current = read();
  apply(current);
}

export function getTheme(): Theme {
  if (current === null) {
    current = read();
  }
  return current;
}

export function setTheme(theme: Theme) {
  current = theme;
  apply(theme, true);
  listeners.forEach((l) => l());
  if (isBrowser()) {
    if (persistTimer !== null) {
      window.clearTimeout(persistTimer);
    }
    persistTimer = window.setTimeout(() => {
      persistTimer = null;
      syncMeta(theme);
      try {
        window.localStorage.setItem(STORAGE_KEY, theme);
      } catch {
        /* ignore */
      }
    }, 0);
  }
}

export function toggleTheme(): Theme {
  const next: Theme = getTheme() === "dark" ? "light" : "dark";
  setTheme(next);
  return next;
}

function prefersReducedMotion(): boolean {
  if (!isBrowser() || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

let fallbackTimer: number | null = null;

function supportsRichThemeTransition(): boolean {
  if (!isBrowser() || typeof window.matchMedia !== "function") return false;
  return window.innerWidth >= 768 && window.matchMedia("(pointer: fine)").matches;
}

/**
 * Đổi Dark <-> Light mượt mà: dùng View Transitions API lan toả hình tròn từ
 * vị trí nút bấm trên desktop (Chrome/Edge/Safari 18+) và chuyển tức thì trên
 * thiết bị di động / cảm ứng để giữ INP luôn dưới ngưỡng Good (< 200ms).
 */
export function toggleThemeWithTransition(origin?: { x: number; y: number }): Theme {
  const next: Theme = getTheme() === "dark" ? "light" : "dark";
  if (!isBrowser() || prefersReducedMotion() || !supportsRichThemeTransition()) {
    setTheme(next);
    return next;
  }

  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => {
      ready: Promise<void>;
      finished: Promise<void>;
    };
  };

  if (typeof doc.startViewTransition === "function") {
    const x = origin?.x ?? window.innerWidth / 2;
    const y = origin?.y ?? window.innerHeight / 2;
    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );
    const root = document.documentElement;
    root.setAttribute("data-theme-transition", "true");

    const transition = doc.startViewTransition(() => {
      setTheme(next);
    });

    transition.ready
      .then(() => {
        root.animate(
          {
            clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${endRadius}px at ${x}px ${y}px)`],
          },
          {
            duration: 300,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            pseudoElement: "::view-transition-new(root)",
          },
        );
      })
      .catch(() => {});

    transition.finished
      .catch(() => {})
      .finally(() => {
        root.removeAttribute("data-theme-transition");
      });

    return next;
  }

  if (fallbackTimer !== null) {
    window.clearTimeout(fallbackTimer);
  }
  const root = document.documentElement;
  root.classList.add("theme-transitioning");
  setTheme(next);
  fallbackTimer = window.setTimeout(() => {
    root.classList.remove("theme-transitioning");
    fallbackTimer = null;
  }, 240);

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

  // Follow OS prefers-color-scheme changes automatically only when the user has
  // not stored an explicit light/dark override (never clear a pinned preference).
  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onSchemeChange = () => {
      try {
        const stored = window.localStorage.getItem(STORAGE_KEY);
        if (stored === "light" || stored === "dark") return;
      } catch {
        /* ignore */
      }
      const next: Theme = mq.matches ? "dark" : "light";
      if (next === current) return;
      current = next;
      apply(current);
      listeners.forEach((l) => l());
    };
    mq.addEventListener("change", onSchemeChange);
  }
}

export const themeStore = {
  subscribe: subscribeTheme,
  getSnapshot: getTheme,
  getServerSnapshot: (): Theme => "dark",
};
