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

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function getEdgeInstallScriptUrl(pageOrigin?: string): string {
  const explicit = pageOrigin ? stripTrailingSlashes(pageOrigin.trim()) : "";
  if (explicit) return `${explicit}/install-edge.sh`;
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${stripTrailingSlashes(window.location.origin)}/install-edge.sh`;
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
  const masterApiUrl = stripTrailingSlashes(opts.masterApiUrl.trim());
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

export interface LinuxOpsCommands {
  status: string;
  logs: string;
  restart: string;
  stop: string;
}

export function buildLinuxOpsCommands(): LinuxOpsCommands {
  const cli =
    '$([ -x /home/container/streamkeeper/sk-edge ] && echo /home/container/streamkeeper/sk-edge || echo "$HOME/streamkeeper/sk-edge")';
  return {
    status: `${cli} status`,
    logs: `${cli} logs`,
    restart: `${cli} restart`,
    stop: `${cli} stop`,
  };
}

/**
 * Safe read-only snippet (destructive commands are intentionally commented out
 * so pasting the whole block can never accidentally stop a running worker).
 */
export function buildLinuxOpsSnippet(): string {
  return [
    "sk-edge status   # Xem trang thai, RAM/CPU cgroup, dung luong scratch & log",
    "# sk-edge logs   # Xem log realtime (Ctrl+C thoat an toan)",
    "# sk-edge restart",
    "# sk-edge stop",
  ].join("\n");
}

export interface FleetNodeIdentity {
  node_name?: string | null;
  hostname?: string | null;
  created_at?: string | null;
  system_info?: {
    os?: {
      cloud_provider?: string | null;
    } | null;
  } | null;
}

const PAAS_NODE_PATTERN =
  /(?:northflank|koyeb|render|railway|fly\.io|^edge-(?:nf|koyeb|render|paas)(?:-|$)|-nf-)/i;

/**
 * Identify whether an edge worker node runs on a metered/free PaaS tier
 * (Northflank, Koyeb, Render, etc.) that should stagger claim polls behind VPS nodes.
 */
export function isPaasWorkerNode(node: FleetNodeIdentity): boolean {
  const name = (node.node_name ?? "").trim();
  const host = (node.hostname ?? "").trim();
  const provider = (node.system_info?.os?.cloud_provider ?? "").trim();
  return (
    PAAS_NODE_PATTERN.test(name) ||
    PAAS_NODE_PATTERN.test(host) ||
    /(?:northflank|koyeb|render|railway)/i.test(provider)
  );
}

export interface PaasAutoDefaults {
  /** Number of other PaaS nodes currently present in the fleet. */
  paasCount: number;
  /** Auto-staggered CLAIM_POLL_INTERVAL (12s, 15s, 18s, ..., capped at 30s). */
  claimPollInterval: number;
  /** Next unused Northflank/PaaS node name (e.g. edge-nf-01, edge-nf-02, ...). */
  suggestedNodeName: string;
  /** Safe slot recommendation for 512MB RAM PaaS containers (e.g. nf-compute-20). */
  recommendedMaxSlots: number;
}

export const PAAS_DEFAULT_HEARTBEAT_INTERVAL = 10;
export const PAAS_RECOMMENDED_MAX_SLOTS = 6;
export const PAAS_BASE_CLAIM_POLL_INTERVAL = 12;
export const PAAS_STEP_CLAIM_POLL_INTERVAL = 3;
export const PAAS_MAX_CLAIM_POLL_INTERVAL = 30;

/**
 * Compute staggered PaaS defaults from the existing fleet so admins never have
 * to remember which CLAIM_POLL_INTERVAL or node number was used on earlier nodes.
 */
export function suggestPaasDefaults(
  existingNodes: ReadonlyArray<FleetNodeIdentity>,
  excludeNodeName?: string,
): PaasAutoDefaults {
  const excluded = (excludeNodeName ?? "").trim().toLowerCase();
  const usedNames = new Set<string>();
  let paasCount = 0;

  for (const node of existingNodes) {
    const cleanName = (node.node_name ?? "").trim().toLowerCase();
    if (cleanName) usedNames.add(cleanName);
    if (excluded && cleanName === excluded) continue;
    if (isPaasWorkerNode(node)) paasCount += 1;
  }

  let nextIdx = 1;
  let suggestedNodeName = "edge-nf-01";
  while (nextIdx < 1000) {
    const candidate = `edge-nf-${String(nextIdx).padStart(2, "0")}`;
    if (!usedNames.has(candidate)) {
      suggestedNodeName = candidate;
      break;
    }
    nextIdx += 1;
  }

  const claimPollInterval = Math.min(
    PAAS_MAX_CLAIM_POLL_INTERVAL,
    PAAS_BASE_CLAIM_POLL_INTERVAL + paasCount * PAAS_STEP_CLAIM_POLL_INTERVAL,
  );

  return {
    paasCount,
    claimPollInterval,
    suggestedNodeName,
    recommendedMaxSlots: PAAS_RECOMMENDED_MAX_SLOTS,
  };
}

/**
 * Compute the deterministic CLAIM_POLL_INTERVAL for an existing fleet node:
 * non-PaaS (VPS/SSH) nodes stay at 1.5s, while PaaS nodes stagger 12s, 15s, 18s...
 */
export function computeExistingNodePollInterval(
  existingNodes: ReadonlyArray<FleetNodeIdentity>,
  targetNode: FleetNodeIdentity,
): number {
  if (!isPaasWorkerNode(targetNode)) return 1.5;
  const targetName = (targetNode.node_name ?? "").trim().toLowerCase();
  const paasNodes = existingNodes
    .filter((n) => isPaasWorkerNode(n))
    .slice()
    .sort((a, b) => {
      const ca = a.created_at ?? "";
      const cb = b.created_at ?? "";
      if (ca !== cb) return ca < cb ? -1 : 1;
      return (a.node_name ?? "").localeCompare(b.node_name ?? "");
    });
  const rank = paasNodes.findIndex((n) => (n.node_name ?? "").trim().toLowerCase() === targetName);
  const idx = rank >= 0 ? rank : paasNodes.length;
  return Math.min(
    PAAS_MAX_CLAIM_POLL_INTERVAL,
    PAAS_BASE_CLAIM_POLL_INTERVAL + idx * PAAS_STEP_CLAIM_POLL_INTERVAL,
  );
}

export interface PaasEnvOptions {
  masterApiUrl: string;
  nodeName?: string;
  region?: string;
  maxSlots: number;
  workerAuthToken?: string;
  claimPollInterval?: number | "auto";
  heartbeatInterval?: number;
  includeTokenPlaceholder?: boolean;
  maskToken?: boolean;
}

/**
 * Build a unified 10-line `KEY=VALUE` block suitable for pasting directly into
 * Northflank (Runtime variables -> Env tab), Koyeb, or Render.
 *
 * Defaults to `CLAIM_POLL_INTERVAL=auto` so Master dynamically staggers PaaS
 * nodes behind VPS/SSH nodes on `/register` & `/heartbeat` (and Rust applies
 * ±15% jitter). Intentionally omits `SCRATCH_DIR` (official Docker image locks
 * `/tmp/streamkeeper-edge` for non-root UID 10001) and `HLS_CONTAINER` (auto-synced).
 */
export function buildPaasEnvSnippet(opts: PaasEnvOptions): string {
  const masterApiUrl = stripTrailingSlashes(opts.masterApiUrl.trim());
  const nodeName = (opts.nodeName ?? "").trim() || "edge-nf-01";
  const region = (opts.region ?? "").trim() || "default";
  const slots = clampSlots(opts.maxSlots);
  const pollValue =
    opts.claimPollInterval === undefined || opts.claimPollInterval === "auto"
      ? "auto"
      : Number.isFinite(opts.claimPollInterval) && opts.claimPollInterval > 0
        ? String(Math.round(Math.min(60, Math.max(0.5, opts.claimPollInterval)) * 10) / 10)
        : "auto";
  const heartbeatInterval =
    opts.heartbeatInterval !== undefined &&
    Number.isFinite(opts.heartbeatInterval) &&
    opts.heartbeatInterval > 0
      ? Math.min(60, Math.max(2, Math.trunc(opts.heartbeatInterval)))
      : PAAS_DEFAULT_HEARTBEAT_INTERVAL;
  const trimmedToken = (opts.workerAuthToken ?? "").trim();

  const lines = [
    `MASTER_API_URL=${masterApiUrl}`,
    `NODE_NAME=${nodeName}`,
    `NODE_REGION=${region}`,
    `MAX_CONCURRENT_SLOTS=${slots}`,
  ];
  if (trimmedToken) {
    const shownToken = opts.maskToken ? maskWorkerToken(trimmedToken) : trimmedToken;
    lines.push(`WORKER_AUTH_TOKEN=${shownToken}`);
  } else if (opts.includeTokenPlaceholder) {
    lines.push("WORKER_AUTH_TOKEN=<ISSUE_TOKEN_ABOVE>");
  }
  lines.push(
    `CLAIM_POLL_INTERVAL=${pollValue}`,
    `HEARTBEAT_INTERVAL=${heartbeatInterval}`,
    "RECORDER_ENGINE=auto",
    "ENABLE_DISTRIBUTED_EXPORT=false",
    "RUST_LOG=info",
  );
  return lines.join("\n");
}

/**
 * Template for the single `ENV_NORTHFLANK` GitHub Actions secret consumed by
 * `.github/workflows/edge-worker.yml` to auto-redeploy Northflank services.
 */
export function buildNorthflankAutoDeploySnippet(
  projectId = "default",
  serviceIds = "northflank-node,northflank-node-2",
): string {
  const cleanProject = projectId.trim() || "default";
  const cleanServices = serviceIds.trim() || "northflank-node,northflank-node-2";
  return [
    "# Format: project_id|service1,service2|api_token",
    `${cleanProject}|${cleanServices}|<NORTHFLANK_API_TOKEN>`,
  ].join("\n");
}
