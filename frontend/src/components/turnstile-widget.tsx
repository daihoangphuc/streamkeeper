import { useEffect, useRef, useSyncExternalStore } from "react";
import { getTurnstileLang, useT, type Lang } from "@/lib/i18n";
import { themeStore } from "@/lib/theme";

type TurnstileRenderOptions = {
  sitekey: string;
  theme?: "light" | "dark" | "auto";
  language?: string;
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
  "error-callback"?: () => void;
};

type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
};

type TurnstileWindow = Window & {
  turnstile?: TurnstileApi;
};

const TURNSTILE_SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptPromise: Promise<TurnstileApi | null> | null = null;

function loadTurnstileApi(): Promise<TurnstileApi | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  const win = window as TurnstileWindow;
  if (win.turnstile) return Promise.resolve(win.turnstile);
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${TURNSTILE_SCRIPT_SRC}"]`,
    );
    if (existing) {
      existing.addEventListener(
        "load",
        () => resolve((window as TurnstileWindow).turnstile ?? null),
        {
          once: true,
        },
      );
      existing.addEventListener("error", () => resolve(null), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.addEventListener("load", () => resolve((window as TurnstileWindow).turnstile ?? null), {
      once: true,
    });
    script.addEventListener(
      "error",
      () => {
        scriptPromise = null;
        resolve(null);
      },
      { once: true },
    );
    document.head.appendChild(script);
  });

  return scriptPromise;
}

export function TurnstileWidget({
  siteKey,
  lang,
  resetNonce,
  onToken,
}: {
  siteKey: string;
  lang: Lang;
  resetNonce: number;
  onToken: (token: string | null) => void;
}) {
  const tr = useT();
  const theme = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.getSnapshot,
    themeStore.getServerSnapshot,
  );
  const turnstileLang = getTurnstileLang(lang);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | null>(null);
  const onTokenRef = useRef(onToken);

  useEffect(() => {
    onTokenRef.current = onToken;
  }, [onToken]);

  useEffect(() => {
    let cancelled = false;
    void loadTurnstileApi().then((api) => {
      if (cancelled || !api || !containerRef.current) return;
      try {
        widgetIdRef.current = api.render(containerRef.current, {
          sitekey: siteKey,
          theme,
          language: turnstileLang,
          callback: (token: string) => onTokenRef.current(token),
          "expired-callback": () => onTokenRef.current(null),
          "error-callback": () => onTokenRef.current(null),
        });
      } catch {
        onTokenRef.current(null);
      }
    });

    return () => {
      cancelled = true;
      const api = (window as TurnstileWindow).turnstile;
      if (api && widgetIdRef.current) {
        try {
          api.remove(widgetIdRef.current);
        } catch {
          /* ignore cleanup error */
        }
        widgetIdRef.current = null;
      }
    };
  }, [turnstileLang, siteKey, theme]);

  useEffect(() => {
    if (resetNonce === 0) return;
    const api = (window as TurnstileWindow).turnstile;
    if (api && widgetIdRef.current) {
      try {
        api.reset(widgetIdRef.current);
      } catch {
        /* ignore reset error */
      }
    }
    onTokenRef.current(null);
  }, [resetNonce]);

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label={tr("page.login.turnstileAria")}
      className="flex min-h-[65px] items-center justify-center overflow-x-auto"
    />
  );
}
