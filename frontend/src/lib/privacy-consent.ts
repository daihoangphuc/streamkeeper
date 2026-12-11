const PENDING_PRIVACY_CONSENT_KEY = "streamkeeper.pending_privacy_consent.v1";
const PENDING_PRIVACY_CONSENT_TTL_MS = 15 * 60 * 1000;

/** Mark that the user explicitly ticked the unchecked privacy checkbox on /login before OAuth. */
export function markPendingPrivacyConsent(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(PENDING_PRIVACY_CONSENT_KEY, String(Date.now()));
  } catch {
    /* ignore storage failures */
  }
}

export function clearPendingPrivacyConsent(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(PENDING_PRIVACY_CONSENT_KEY);
  } catch {
    /* ignore storage failures */
  }
}

export function hasPendingPrivacyConsent(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.sessionStorage.getItem(PENDING_PRIVACY_CONSENT_KEY);
    if (!raw) return false;
    const ts = Number(raw);
    const valid = Number.isFinite(ts) && Date.now() - ts <= PENDING_PRIVACY_CONSENT_TTL_MS;
    if (!valid) {
      window.sessionStorage.removeItem(PENDING_PRIVACY_CONSENT_KEY);
    }
    return valid;
  } catch {
    return false;
  }
}

export function consumePendingPrivacyConsent(): boolean {
  const valid = hasPendingPrivacyConsent();
  clearPendingPrivacyConsent();
  return valid;
}
