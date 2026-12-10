const PENDING_PRIVACY_CONSENT_KEY = "streamkeeper.pending_privacy_consent.v1";

/** Mark that the user explicitly ticked the unchecked privacy checkbox on /login before OAuth. */
export function markPendingPrivacyConsent(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(PENDING_PRIVACY_CONSENT_KEY, String(Date.now()));
  } catch {
    /* ignore storage failures */
  }
}

export function consumePendingPrivacyConsent(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.sessionStorage.getItem(PENDING_PRIVACY_CONSENT_KEY);
    if (!raw) return false;
    window.sessionStorage.removeItem(PENDING_PRIVACY_CONSENT_KEY);
    const ts = Number(raw);
    // Accept only fresh opt-in ticks within the last 15 minutes (OAuth roundtrip window).
    return Number.isFinite(ts) && Date.now() - ts <= 15 * 60 * 1000;
  } catch {
    return false;
  }
}
