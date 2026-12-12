import { useSyncExternalStore } from "react";

const DISMISS_SESSION_KEY = "streamkeeper.adblock_notice_dismissed.v1";

type AdblockSnapshot = {
  detected: boolean;
  dismissed: boolean;
};

function readDismissed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(DISMISS_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

let snapshot: AdblockSnapshot = {
  detected: false,
  dismissed: readDismissed(),
};

const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /* ignore subscriber errors */
    }
  });
}

export function markAdblockDetected(): void {
  if (snapshot.detected) return;
  snapshot = { detected: true, dismissed: snapshot.dismissed || readDismissed() };
  notify();
}

export function dismissAdblockNotice(): void {
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.setItem(DISMISS_SESSION_KEY, "1");
    } catch {
      /* ignore storage errors */
    }
  }
  if (snapshot.dismissed) return;
  snapshot = { ...snapshot, dismissed: true };
  notify();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

const SERVER_SNAPSHOT: AdblockSnapshot = { detected: false, dismissed: false };

export function useAdblockState(): AdblockSnapshot {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => SERVER_SNAPSHOT,
  );
}
