import { useSyncExternalStore } from "react";

export type AdConsentChoice = "unset" | "contextual" | "all";

const STORAGE_KEY = "streamkeeper.ad_consent.v1";

let cachedChoice: AdConsentChoice | null = null;
const listeners = new Set<() => void>();

function normalizeChoice(raw: string | null | undefined): AdConsentChoice {
  if (raw === "all" || raw === "contextual") return raw;
  return "unset";
}

function readStoredChoice(): AdConsentChoice {
  if (cachedChoice !== null) return cachedChoice;
  if (typeof window === "undefined") return "unset";
  try {
    cachedChoice = normalizeChoice(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    cachedChoice = "unset";
  }
  return cachedChoice;
}

function notify(): void {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /* ignore subscriber errors */
    }
  });
}

export function getAdConsent(): AdConsentChoice {
  return readStoredChoice();
}

export function setAdConsent(choice: AdConsentChoice): void {
  cachedChoice = choice;
  if (typeof window !== "undefined") {
    try {
      if (choice === "unset") {
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, choice);
      }
    } catch {
      /* ignore storage errors */
    }
  }
  notify();
}

export function subscribeAdConsent(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useAdConsent(): AdConsentChoice {
  return useSyncExternalStore(subscribeAdConsent, getAdConsent, () => "unset");
}
