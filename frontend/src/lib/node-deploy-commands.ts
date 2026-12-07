/**
 * Pure deployment command builders for StreamKeeper Edge Worker nodes.
 *
 * Shared across NodeSetupModal and NodeDetailModal so Docker and Linux SSH
 * 1-shot snippets always stay consistent, properly quoted, and unit-testable.
 */

export const DEFAULT_CONSOLE_ORIGIN = "https://streamkeeper.dpdns.org";

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function maskWorkerToken(token: string, short = false): string {
  const trimmed = token.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 12) return "••••••••";
  return short ? `${trimmed.slice(0, 8)}…` : `${trimmed.slice(0, 8)}…${trimmed.slice(-6)}`;
}

export function getEdgeInstallScriptUrl(pageOrigin?: string): string {
  const explicit = pageOrigin?.trim().replace(/\/+$/, "");
  if (explicit) return `${explicit}/install-edge.sh`;
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin.replace(/\/+$/, "")}/install-edge.sh`;
  }
  return `${DEFAULT_CONSOLE_ORIGIN}/install-edge.sh`;
}

function clampSlots(maxSlots: number): number {
  if (!Number.isFinite(maxSlots) || maxSlots <= 0) return 4;
  return Math.max(1, Math.min(100, Math.trunc(maxSlots)));
}

export interface LinuxOneShotOptions {
  scriptUrl: string;
  masterApiUrl: string;
  nodeName?: string;
  region?: string;
  maxSlots: number;
  workerAuthToken?: string;
  maskToken?: boolean;
}

export function buildLinuxOneShotCommand(opts: LinuxOneShotOptions): string {
  const scriptUrl = opts.scriptUrl.trim() || `${DEFAULT_CONSOLE_ORIGIN}/install-edge.sh`;
  const masterApiUrl = opts.masterApiUrl.trim().replace(/\/+$/, "");
  const trimmedName = (opts.nodeName ?? "").trim();
  const nodeNameExpr = trimmedName
    ? shellSingleQuote(trimmedName)
    : '"edge-ssh-$(hostname)-$(date +%H%M%S)"';
  const region = (opts.region ?? "").trim() || "default";
  const slots = clampSlots(opts.maxSlots);
  const trimmedToken = (opts.workerAuthToken ?? "").trim();

  const lines = [
    `curl -fsSL ${shellSingleQuote(scriptUrl)} | \\`,
    `  MASTER_API_URL=${shellSingleQuote(masterApiUrl)} \\`,
    `  NODE_NAME=${nodeNameExpr} \\`,
    `  NODE_REGION=${shellSingleQuote(region)} \\`,
    `  MAX_CONCURRENT_SLOTS=${slots} \\`,
  ];
  if (trimmedToken) {
    const shownToken = opts.maskToken ? maskWorkerToken(trimmedToken) : trimmedToken;
    lines.push(`  WORKER_AUTH_TOKEN=${shellSingleQuote(shownToken)} \\`);
  }
  lines.push("  bash");
  return lines.join("\n");
}

export function buildLinuxOpsSnippet(): string {
  return [
    'BASE=$([ -d /home/container ] && echo /home/container/streamkeeper || echo "$HOME/streamkeeper")',
    'tail -f "$BASE/logs/edge.log"',
    'bash "$BASE/stop.sh"',
    'du -sh "$BASE/scratch"',
  ].join("\n");
}
