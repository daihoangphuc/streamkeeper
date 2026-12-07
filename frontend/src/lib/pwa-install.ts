/**
 * Progressive Web App install controller following modern web platform patterns:
 * - Prefers standard `navigator.install()` directly inside click activation when supported
 * - Falls back to single-use `beforeinstallprompt` (discarding the event before awaiting)
 * - Stays hidden when already installed (standalone display mode) or unsupported
 */
import { useCallback, useState, useSyncExternalStore } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

interface NavigatorWithInstall extends Navigator {
  install?: () => Promise<unknown>;
  standalone?: boolean;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let installedInSession = false;
let initialized = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

function isStandaloneDisplay(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as NavigatorWithInstall;
  if (nav.standalone === true) return true;
  try {
    return window.matchMedia("(display-mode: standalone)").matches;
  } catch {
    return false;
  }
}

function hasWebInstallApi(): boolean {
  if (typeof window === "undefined") return false;
  return typeof (window.navigator as NavigatorWithInstall).install === "function";
}

function ensureListeners(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  window.addEventListener("beforeinstallprompt", (event: Event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    notify();
  });

  window.addEventListener("appinstalled", () => {
    installedInSession = true;
    deferredPrompt = null;
    notify();
  });

  try {
    const mq = window.matchMedia("(display-mode: standalone)");
    mq.addEventListener?.("change", () => notify());
  } catch {
    // Ignore matchMedia listener errors on older engines
  }
}

function subscribe(cb: () => void): () => void {
  ensureListeners();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function getSnapshot(): boolean {
  if (typeof window === "undefined") return false;
  ensureListeners();
  if (installedInSession || isStandaloneDisplay()) return false;
  return hasWebInstallApi() || deferredPrompt !== null;
}

function getServerSnapshot(): boolean {
  return false;
}

export function usePwaInstall(): {
  canInstall: boolean;
  installing: boolean;
  install: () => Promise<void>;
} {
  const canInstall = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const [installing, setInstalling] = useState(false);

  const install = useCallback(async () => {
    if (installing || typeof window === "undefined") return;
    const nav = window.navigator as NavigatorWithInstall;

    if (typeof nav.install === "function") {
      setInstalling(true);
      try {
        await nav.install();
        installedInSession = true;
        notify();
      } catch {
        // User dismissed or install not allowed — keep UI unobtrusive
      } finally {
        setInstalling(false);
      }
      return;
    }

    const promptEvent = deferredPrompt;
    if (!promptEvent) return;
    // Discard single-use event before awaiting prompt()
    deferredPrompt = null;
    notify();
    setInstalling(true);
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice.outcome === "accepted") {
        installedInSession = true;
        notify();
      }
    } catch {
      // Dismissed or unavailable
    } finally {
      setInstalling(false);
    }
  }, [installing]);

  return { canInstall, installing, install };
}
