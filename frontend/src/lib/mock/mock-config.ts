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
  const raw = import.meta.env?.VITE_USE_MOCK_API;
  if (raw === undefined || raw === "") return true;
  return String(raw).toLowerCase() !== "false";
};

export const DEFAULT_MOCK_CONFIG: MockConfig = {
  enabled: envEnabled(),
  minLatencyMs: 250,
  maxLatencyMs: 900,
  errorRate: 0,
  forceStatus: null,
  forceNetworkError: false,
};

export const MOCK_PRESETS = {
  fast: {
    minLatencyMs: 0,
    maxLatencyMs: 80,
    errorRate: 0,
    forceStatus: null,
    forceNetworkError: false,
  },
  realistic: {
    minLatencyMs: 250,
    maxLatencyMs: 900,
    errorRate: 0,
    forceStatus: null,
    forceNetworkError: false,
  },
  slow: {
    minLatencyMs: 1500,
    maxLatencyMs: 4000,
    errorRate: 0,
    forceStatus: null,
    forceNetworkError: false,
  },
  flaky: {
    minLatencyMs: 300,
    maxLatencyMs: 1600,
    errorRate: 0.35,
    forceStatus: null,
    forceNetworkError: false,
  },
  offline: {
    minLatencyMs: 100,
    maxLatencyMs: 400,
    errorRate: 0,
    forceStatus: null,
    forceNetworkError: true,
  },
  unauthorized: {
    minLatencyMs: 150,
    maxLatencyMs: 400,
    errorRate: 0,
    forceStatus: 401,
    forceNetworkError: false,
  },
} satisfies Record<string, Omit<MockConfig, "enabled">>;

export type MockPresetName = keyof typeof MOCK_PRESETS;

function sanitize(config: MockConfig): MockConfig {
  const min = Math.max(0, Math.round(config.minLatencyMs) || 0);
  const max = Math.max(min, Math.round(config.maxLatencyMs) || min);
  return {
    enabled: !!config.enabled,
    minLatencyMs: min,
    maxLatencyMs: max,
    errorRate: Math.min(1, Math.max(0, config.errorRate || 0)),
    forceStatus: config.forceStatus ?? null,
    forceNetworkError: !!config.forceNetworkError,
  };
}

function read(): MockConfig {
  if (typeof window === "undefined") return DEFAULT_MOCK_CONFIG;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_MOCK_CONFIG;
    return sanitize({ ...DEFAULT_MOCK_CONFIG, ...(JSON.parse(raw) as Partial<MockConfig>) });
  } catch {
    return DEFAULT_MOCK_CONFIG;
  }
}

let current: MockConfig = read();
const listeners = new Set<() => void>();

function commit(next: MockConfig) {
  current = sanitize(next);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
    } catch {
      // Storage can be unavailable (private mode) — keep the in-memory value.
    }
  }
  listeners.forEach((l) => l());
}

export function getMockConfig(): MockConfig {
  return current;
}

export function setMockConfig(patch: Partial<MockConfig>): void {
  commit({ ...current, ...patch });
}

export function applyMockPreset(name: MockPresetName): void {
  commit({ ...current, ...MOCK_PRESETS[name] });
}

export function resetMockConfig(): void {
  commit(DEFAULT_MOCK_CONFIG);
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
