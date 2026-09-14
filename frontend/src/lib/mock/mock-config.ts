/**
 * Runtime switches for the mock transport: network latency and random failures
 * so loading / error states can be exercised before the backend exists.
 * Persisted in localStorage so a reload keeps the chosen profile.
 */

export type MockConfig = {
  enabled: boolean;
  minLatencyMs: number;
  maxLatencyMs: number;
  /** 0..1 — probability that a call fails with a random HTTP error. */
  errorRate: number;
  /** Force every call to fail with this HTTP status. */
  forceStatus: number | null;
  /** Force every call to fail as a transport/offline error. */
  forceNetworkError: boolean;
};

const STORAGE_KEY = "streamkeeper.mock_config";

const envEnabled = (): boolean => {
  // In production builds, mock API is strictly disabled
  if (import.meta.env.PROD) return false;
  const raw = import.meta.env?.VITE_USE_MOCK_API;
  if (raw === undefined || raw === "") return false;
  return String(raw).toLowerCase() === "true";
};

export const DEFAULT_MOCK_CONFIG: MockConfig = {
  enabled: envEnabled(),
  minLatencyMs: 250,
  maxLatencyMs: 900,
  errorRate: 0,
  forceStatus: null,
  forceNetworkError: false,
};

function sanitize(config: MockConfig): MockConfig {
  const min = Math.max(0, Math.round(config.minLatencyMs) || 0);
  const max = Math.max(min, Math.round(config.maxLatencyMs) || min);
  // Production never allows mock to be enabled
  const enabled = import.meta.env.PROD ? false : !!config.enabled;
  return {
    enabled,
    minLatencyMs: min,
    maxLatencyMs: max,
    errorRate: Math.min(1, Math.max(0, config.errorRate || 0)),
    forceStatus: config.forceStatus ?? null,
    forceNetworkError: !!config.forceNetworkError,
  };
}

function read(): MockConfig {
  if (typeof window === "undefined") return DEFAULT_MOCK_CONFIG;
  if (import.meta.env.PROD || !envEnabled()) {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
    return DEFAULT_MOCK_CONFIG;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_MOCK_CONFIG;
    return sanitize({ ...DEFAULT_MOCK_CONFIG, ...(JSON.parse(raw) as Partial<MockConfig>) });
  } catch {
    return DEFAULT_MOCK_CONFIG;
  }
}

const current: MockConfig = read();
const listeners = new Set<() => void>();

export function getMockConfig(): MockConfig {
  return current;
}

export function isMockEnabled(): boolean {
  return current.enabled;
}

export const mockConfigStore = {
  subscribe(cb: () => void) {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  getSnapshot: () => current,
  getServerSnapshot: () => DEFAULT_MOCK_CONFIG,
};
