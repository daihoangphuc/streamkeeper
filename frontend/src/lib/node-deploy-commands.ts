/**
 * Pure deployment command builders for StreamKeeper Edge Worker nodes.
 *
 * Shared across NodeSetupModal and NodeDetailModal so Docker and Linux SSH
 * 1-shot snippets always stay consistent, properly quoted, and unit-testable.
 */

export const DEFAULT_CONSOLE_ORIGIN = "https://streamkeeper.dpdns.org";
export const EDGE_WORKER_DOCKER_IMAGE =
  "ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest";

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

const SMOL_NODE_PATTERN = /(?:smolmachines|smolvm|^edge-smol(?:-|$)|-smol-|^smol-)/i;
const SMOL_HOST_PATTERN = /(?:^machine-[0-9a-f]{32}$|smolmachines|smolvm)/i;

/**
 * Identify whether an edge worker node runs on metered Smol Machines Cloud
 * ($0.05/GB egress) that should sit in Tier 3 behind VPS and free PaaS nodes,
 * yet still claim jobs before the Main VPS local recorder (45s grace window).
 */
export function isSmolWorkerNode(node: FleetNodeIdentity): boolean {
  const name = (node.node_name ?? "").trim();
  const host = (node.hostname ?? "").trim();
  const provider = (node.system_info?.os?.cloud_provider ?? "").trim();
  return SMOL_NODE_PATTERN.test(name) || SMOL_HOST_PATTERN.test(host) || /smol/i.test(provider);
}

/**
 * Identify whether an edge worker node runs on a metered/free PaaS tier
 * (Northflank, Koyeb, Render, etc.) that should stagger claim polls behind VPS nodes.
 */
export function isPaasWorkerNode(node: FleetNodeIdentity): boolean {
  if (isSmolWorkerNode(node)) return false;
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

export const SMOL_DEFAULT_CPUS = 2;
export const SMOL_DEFAULT_MEMORY_MIB = 2048;
export const SMOL_RECOMMENDED_MAX_SLOTS = 8;
export const SMOL_BASE_CLAIM_POLL_INTERVAL = 32;
export const SMOL_STEP_CLAIM_POLL_INTERVAL = 2;
export const SMOL_MAX_CLAIM_POLL_INTERVAL = 36;

export interface SmolAutoDefaults {
  /** Number of other Smol Machines nodes currently present in the fleet. */
  smolCount: number;
  /** Tier-3 metered CLAIM_POLL_INTERVAL (32s, 34s, capped at 36s < 45s Main VPS grace). */
  claimPollInterval: number;
  /** Next unused Smol node name (e.g. edge-smol-01, edge-smol-02, ...). */
  suggestedNodeName: string;
  /** Safe slot recommendation for 2 vCPU / 2048 MiB Smol microVM. */
  recommendedMaxSlots: number;
  defaultCpus: number;
  defaultMemoryMib: number;
}

/**
 * Compute Tier-3 staggered defaults for Smol Machines nodes so they stay behind
 * unmetered VPS (1.5s) and free PaaS (12..30s) while still claiming before Main VPS (45s).
 */
export function suggestSmolDefaults(
  existingNodes: ReadonlyArray<FleetNodeIdentity>,
  excludeNodeName?: string,
): SmolAutoDefaults {
  const excluded = (excludeNodeName ?? "").trim().toLowerCase();
  const usedNames = new Set<string>();
  let smolCount = 0;

  for (const node of existingNodes) {
    const cleanName = (node.node_name ?? "").trim().toLowerCase();
    if (cleanName) usedNames.add(cleanName);
    if (excluded && cleanName === excluded) continue;
    if (isSmolWorkerNode(node)) smolCount += 1;
  }

  let nextIdx = 1;
  let suggestedNodeName = "edge-smol-01";
  while (nextIdx < 1000) {
    const candidate = `edge-smol-${String(nextIdx).padStart(2, "0")}`;
    if (!usedNames.has(candidate)) {
      suggestedNodeName = candidate;
      break;
    }
    nextIdx += 1;
  }

  const claimPollInterval = Math.min(
    SMOL_MAX_CLAIM_POLL_INTERVAL,
    SMOL_BASE_CLAIM_POLL_INTERVAL + smolCount * SMOL_STEP_CLAIM_POLL_INTERVAL,
  );

  return {
    smolCount,
    claimPollInterval,
    suggestedNodeName,
    recommendedMaxSlots: SMOL_RECOMMENDED_MAX_SLOTS,
    defaultCpus: SMOL_DEFAULT_CPUS,
    defaultMemoryMib: SMOL_DEFAULT_MEMORY_MIB,
  };
}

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
 * Tier 1 VPS/SSH = 1.5s, Tier 2 free PaaS = 12..30s, Tier 3 metered Smol = 32..36s.
 */
export function computeExistingNodePollInterval(
  existingNodes: ReadonlyArray<FleetNodeIdentity>,
  targetNode: FleetNodeIdentity,
): number {
  const isSmol = isSmolWorkerNode(targetNode);
  const isPaas = !isSmol && isPaasWorkerNode(targetNode);
  if (!isSmol && !isPaas) return 1.5;

  const targetName = (targetNode.node_name ?? "").trim().toLowerCase();
  const tierNodes = existingNodes
    .filter((n) => (isSmol ? isSmolWorkerNode(n) : isPaasWorkerNode(n)))
    .slice()
    .sort((a, b) => {
      const ca = a.created_at ?? "";
      const cb = b.created_at ?? "";
      if (ca !== cb) return ca < cb ? -1 : 1;
      return (a.node_name ?? "").localeCompare(b.node_name ?? "");
    });
  const rank = tierNodes.findIndex((n) => (n.node_name ?? "").trim().toLowerCase() === targetName);
  const idx = rank >= 0 ? rank : tierNodes.length;
  if (isSmol) {
    return Math.min(
      SMOL_MAX_CLAIM_POLL_INTERVAL,
      SMOL_BASE_CLAIM_POLL_INTERVAL + idx * SMOL_STEP_CLAIM_POLL_INTERVAL,
    );
  }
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

/**
 * Sanitize a node name into a safe Smol Machines `--name` slug (`[a-z0-9-]`, max 63 chars)
 * so multiple Smol workers on the same account never overwrite each other on `smol cloud rm`.
 */
export function sanitizeSmolMachineName(rawName?: string): string {
  const slug = (rawName ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  return slug || "streamkeeper-edge";
}

function clampSmolCpus(cpus?: number): number {
  if (cpus === undefined || !Number.isFinite(cpus) || cpus <= 0) return SMOL_DEFAULT_CPUS;
  return Math.max(1, Math.min(8, Math.trunc(cpus)));
}

function clampSmolMemoryMib(memoryMib?: number): number {
  if (memoryMib === undefined || !Number.isFinite(memoryMib) || memoryMib <= 0) {
    return SMOL_DEFAULT_MEMORY_MIB;
  }
  return Math.max(512, Math.min(16384, Math.trunc(memoryMib)));
}

export interface SmolOneShotOptions {
  masterApiUrl: string;
  nodeName?: string;
  region?: string;
  maxSlots: number;
  workerAuthToken?: string;
  cpus?: number;
  memoryMib?: number;
  claimPollInterval?: number | "auto";
  includeTokenPlaceholder?: boolean;
  maskToken?: boolean;
}

/**
 * Build a safe 1-shot Smol Machines deploy command:
 * - Removes only the matching machine slug so parallel Smol nodes stay untouched.
 * - Injects `WORKER_AUTH_TOKEN` via `--secret-env` (never persisted on host disk).
 * - Disables distributed MP4 export to avoid double egress ($0.05/GB).
 * - Defaults `CLAIM_POLL_INTERVAL=auto` so Master keeps Smol in Tier 3 (32..36s)
 *   behind VPS/free PaaS while still claiming before Main VPS local fallback (45s).
 */
export function buildSmolOneShotCommand(opts: SmolOneShotOptions): string {
  const masterApiUrl = stripTrailingSlashes(opts.masterApiUrl.trim());
  const effectiveNodeName = (opts.nodeName ?? "").trim() || "edge-smol-01";
  const machineName = sanitizeSmolMachineName(effectiveNodeName);
  const region = (opts.region ?? "").trim() || "default";
  const slots = clampSlots(opts.maxSlots);
  const cpus = clampSmolCpus(opts.cpus);
  const memoryMib = clampSmolMemoryMib(opts.memoryMib);
  const pollValue =
    opts.claimPollInterval === undefined || opts.claimPollInterval === "auto"
      ? "auto"
      : Number.isFinite(opts.claimPollInterval) && opts.claimPollInterval > 0
        ? String(Math.round(Math.min(60, Math.max(0.5, opts.claimPollInterval)) * 10) / 10)
        : "auto";
  const trimmedToken = (opts.workerAuthToken ?? "").trim();

  const rmLine = `smol cloud rm --name ${shellSingleQuote(machineName)} 2>/dev/null || true`;

  const deployLines: string[] = [];
  let hasSecretEnv = false;
  if (trimmedToken) {
    const shownToken = opts.maskToken ? maskWorkerToken(trimmedToken) : trimmedToken;
    deployLines.push(`WORKER_AUTH_TOKEN=${shellSingleQuote(shownToken)} \\`);
    hasSecretEnv = true;
  } else if (opts.includeTokenPlaceholder) {
    deployLines.push("WORKER_AUTH_TOKEN='<ISSUE_TOKEN_ABOVE>' \\");
    hasSecretEnv = true;
  }

  deployLines.push(
    "smol cloud deploy \\",
    `  --name ${shellSingleQuote(machineName)} \\`,
    `  --cpus ${cpus} \\`,
    `  --memory ${memoryMib} \\`,
    "  --network \\",
    "  --disk-durability deferred \\",
    `  -e MASTER_API_URL=${shellSingleQuote(masterApiUrl)} \\`,
    `  -e NODE_NAME=${shellSingleQuote(effectiveNodeName)} \\`,
    `  -e NODE_REGION=${shellSingleQuote(region)} \\`,
    `  -e MAX_CONCURRENT_SLOTS=${slots} \\`,
    `  -e CLAIM_POLL_INTERVAL=${shellSingleQuote(pollValue)} \\`,
    "  -e ENABLE_DISTRIBUTED_EXPORT=false \\",
  );
  if (hasSecretEnv) {
    deployLines.push("  --secret-env WORKER_AUTH_TOKEN=WORKER_AUTH_TOKEN \\");
  }
  deployLines.push(`  ${EDGE_WORKER_DOCKER_IMAGE}`);

  return `${rmLine}\n${deployLines.join("\n")}`;
}

/**
 * First-time Smol CLI installation & browser device login (run once per control host).
 */
export function buildSmolCliInstallSnippet(): string {
  return [
    "curl -sSL https://raw.githubusercontent.com/smol-machines/smol/main/scripts/install.sh | bash",
    'export PATH="$HOME/.local/bin:$PATH"',
    "smol auth login",
  ].join("\n");
}

/**
 * Complete host-side uninstall of `smol` / `smolvm` CLI, auth tokens, caches, and data
 * while leaving `~/.local/bin` on PATH untouched for other host tools.
 * Cloud VM removal stays commented so pasting never accidentally kills a running remote VM.
 */
export function buildSmolHostCleanSnippet(nodeName?: string): string {
  const machine = shellSingleQuote(sanitizeSmolMachineName(nodeName || "edge-smol-01"));
  return [
    `# Optional: destroy cloud VM first -> smol cloud rm --name ${machine}`,
    "smol auth logout 2>/dev/null || true",
    "curl -sSL https://raw.githubusercontent.com/smol-machines/smol/main/scripts/install.sh | bash -s -- --uninstall 2>/dev/null || true",
    "rm -rf ~/.smol ~/.smolvm \\",
    "  ~/.local/bin/smol ~/.local/bin/smolvm \\",
    "  ~/.config/smol ~/.config/smolvm \\",
    "  ~/.cache/smol ~/.cache/smolvm \\",
    "  ~/.local/share/smol ~/.local/share/smolvm",
  ].join("\n");
}

export interface SmolOpsCommands {
  list: string;
  processes: string;
  stop: string;
  start: string;
  remove: string;
}

export function buildSmolOpsCommands(nodeName?: string): SmolOpsCommands {
  const machine = shellSingleQuote(sanitizeSmolMachineName(nodeName || "edge-smol-01"));
  return {
    list: "smol cloud ls",
    processes: `smol machine exec --cloud --name ${machine} -- ps aux`,
    stop: `smol cloud stop --name ${machine}`,
    start: `smol cloud start --name ${machine}`,
    remove: `smol cloud rm --name ${machine}`,
  };
}

export interface SmolAutoDeployOptions {
  nodeName?: string;
  workerAuthToken?: string;
  masterApiUrl?: string;
  region?: string;
  maxSlots?: number;
  cpus?: number;
  memoryMib?: number;
  maskToken?: boolean;
}

/**
 * Template for the single `ENV_SMOL` GitHub Actions secret consumed by
 * `.github/workflows/edge-worker.yml` to auto-redeploy Smol Machines nodes on push.
 */
export function buildSmolAutoDeploySnippet(opts: SmolAutoDeployOptions = {}): string {
  const machine = sanitizeSmolMachineName(opts.nodeName || "edge-smol-01");
  const trimmedToken = (opts.workerAuthToken ?? "").trim();
  const shownToken = trimmedToken
    ? opts.maskToken
      ? maskWorkerToken(trimmedToken)
      : trimmedToken
    : "<WORKER_AUTH_TOKEN>";
  const masterApiUrl = stripTrailingSlashes(
    (opts.masterApiUrl ?? "").trim() || "https://origin.streamkeeper.dpdns.org",
  );
  const region = (opts.region ?? "").trim() || "default";
  const slots = clampSlots(opts.maxSlots ?? SMOL_RECOMMENDED_MAX_SLOTS);
  const cpus = clampSmolCpus(opts.cpus);
  const memoryMib = clampSmolMemoryMib(opts.memoryMib);

  const isAllDefaults =
    masterApiUrl === "https://origin.streamkeeper.dpdns.org" &&
    region === "default" &&
    slots === SMOL_RECOMMENDED_MAX_SLOTS &&
    cpus === SMOL_DEFAULT_CPUS &&
    memoryMib === SMOL_DEFAULT_MEMORY_MIB;

  const entry = isAllDefaults
    ? `${machine}|${shownToken}|<SMOL_API_KEY>`
    : `${machine}|${shownToken}|<SMOL_API_KEY>|${masterApiUrl}|${region}|${slots}|${cpus}|${memoryMib}`;

  return ["# Format: node_name|worker_auth_token|smol_api_key (1 line per Smol node)", entry].join(
    "\n",
  );
}
