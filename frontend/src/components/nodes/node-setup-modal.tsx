import { useEffect, useRef, useState } from "react";
import { Check, Copy, Eye, EyeOff, Terminal, X } from "lucide-react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import type { IssueTokenOverrides } from "@/components/nodes/use-node-provisioning";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getNodeApiOrigin } from "@/lib/api-client";
import {
  buildLinuxOneShotCommand,
  buildLinuxOpsCommands,
  buildNorthflankAutoDeploySnippet,
  buildPaasEnvSnippet,
  buildSmolAutoDeploySnippet,
  buildSmolCliInstallSnippet,
  buildSmolHostCleanSnippet,
  buildSmolOneShotCommand,
  buildSmolOpsCommands,
  getEdgeInstallScriptUrl,
  maskWorkerToken,
  SMOL_DEFAULT_CPUS,
  SMOL_DEFAULT_MEMORY_MIB,
  suggestPaasDefaults,
  suggestSmolDefaults,
  type FleetNodeIdentity,
} from "@/lib/node-deploy-commands";

type SetupPlatformTab = "docker" | "linux" | "hf" | "colab" | "koyeb" | "smol";

export function NodeSetupModal({
  open,
  onClose,
  existingNodes = [],
  workerAuthToken,
  setWorkerAuthToken,
  issuedNodeName,
  provisionedOnce,
  isProvisioningNode,
  customNodeName,
  setCustomNodeName,
  customNodeRegion,
  setCustomNodeRegion,
  customMaxSlots,
  setCustomMaxSlots,
  onIssueToken,
}: {
  open: boolean;
  onClose: () => void;
  lang?: string;
  existingNodes?: ReadonlyArray<FleetNodeIdentity>;
  workerAuthToken: string;
  setWorkerAuthToken: (v: string) => void;
  issuedNodeName: string;
  provisionedOnce: boolean;
  isProvisioningNode: boolean;
  customNodeName: string;
  setCustomNodeName: (v: string) => void;
  customNodeRegion: string;
  setCustomNodeRegion: (v: string) => void;
  customMaxSlots: number;
  setCustomMaxSlots: (v: number) => void;
  onIssueToken: (overrides?: IssueTokenOverrides) => void;
}) {
  const [setupTab, setSetupTab] = useState<SetupPlatformTab>("docker");
  const [showPlainToken, setShowPlainToken] = useState(false);
  const [draftNodeName, setDraftNodeName] = useState(customNodeName);
  const [draftRegion, setDraftRegion] = useState(customNodeRegion);
  const [draftMaxSlots, setDraftMaxSlots] = useState(String(customMaxSlots));
  const [draftPollInterval, setDraftPollInterval] = useState("");
  const [draftSmolCpus, setDraftSmolCpus] = useState(String(SMOL_DEFAULT_CPUS));
  const [draftSmolMemoryMib, setDraftSmolMemoryMib] = useState(String(SMOL_DEFAULT_MEMORY_MIB));
  const [draftSmolPollInterval, setDraftSmolPollInterval] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const userEditedSlotsRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) return;
    setDraftNodeName(customNodeName);
    setDraftRegion(customNodeRegion);
    setDraftMaxSlots(String(customMaxSlots));
    setDraftPollInterval("");
    setDraftSmolCpus(String(SMOL_DEFAULT_CPUS));
    setDraftSmolMemoryMib(String(SMOL_DEFAULT_MEMORY_MIB));
    setDraftSmolPollInterval("");
    userEditedSlotsRef.current = false;
  }, [open, customNodeName, customNodeRegion, customMaxSlots]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const parsedSlots = Number.parseInt(draftMaxSlots, 10);
  const safeSlots =
    Number.isFinite(parsedSlots) && parsedSlots > 0 ? Math.min(100, parsedSlots) : 10;

  const trimmedToken = workerAuthToken.trim();
  const maskedToken = maskWorkerToken(trimmedToken);
  const shortMaskedToken = maskWorkerToken(trimmedToken, true);

  const resolvedNodeName = trimmedToken && issuedNodeName ? issuedNodeName : draftNodeName.trim();
  const dockerNodeNameArg = resolvedNodeName
    ? `"${resolvedNodeName}"`
    : '"edge-vps-$(hostname)-$(date +%H%M%S)"';
  const dockerRegionArg = draftRegion.trim() || "default";

  const nodeApiOrigin = getNodeApiOrigin();
  const installScriptUrl = getEdgeInstallScriptUrl();

  const linuxCopyCmd = buildLinuxOneShotCommand({
    scriptUrl: installScriptUrl,
    masterApiUrl: nodeApiOrigin,
    nodeName: resolvedNodeName,
    region: dockerRegionArg,
    maxSlots: safeSlots,
    workerAuthToken: trimmedToken,
    maskToken: false,
  });
  const linuxDisplayCmd = buildLinuxOneShotCommand({
    scriptUrl: installScriptUrl,
    masterApiUrl: nodeApiOrigin,
    nodeName: resolvedNodeName,
    region: dockerRegionArg,
    maxSlots: safeSlots,
    workerAuthToken: trimmedToken,
    maskToken: !showPlainToken,
  });
  const linuxOps = buildLinuxOpsCommands();

  const hfNodeName = resolvedNodeName || "hf-worker-eu";
  const hfRegion = draftRegion.trim() || "hf-eu";
  const hfSlots = Number.isFinite(parsedSlots) && parsedSlots > 0 ? Math.min(100, parsedSlots) : 15;

  const colabNodeName = resolvedNodeName || "colab-worker";
  const colabRegion = draftRegion.trim() || "us";
  const colabSlots =
    Number.isFinite(parsedSlots) && parsedSlots > 0 ? Math.min(100, parsedSlots) : 20;

  const paasSuggestion = suggestPaasDefaults(
    existingNodes,
    trimmedToken && issuedNodeName ? issuedNodeName : undefined,
  );
  const paasNodeName = resolvedNodeName || paasSuggestion.suggestedNodeName;
  const paasSlots =
    Number.isFinite(parsedSlots) && parsedSlots > 0
      ? Math.min(100, parsedSlots)
      : paasSuggestion.recommendedMaxSlots;
  const parsedPollInterval = Number.parseFloat(draftPollInterval);
  const isCustomPollInterval =
    draftPollInterval.trim() !== "" &&
    Number.isFinite(parsedPollInterval) &&
    parsedPollInterval > 0;
  const effectivePaasPollInterval: number | "auto" = isCustomPollInterval
    ? Math.round(Math.min(60, Math.max(0.5, parsedPollInterval)) * 10) / 10
    : "auto";

  const paasEnvCopy = buildPaasEnvSnippet({
    masterApiUrl: nodeApiOrigin,
    nodeName: paasNodeName,
    region: dockerRegionArg,
    maxSlots: paasSlots,
    workerAuthToken: trimmedToken,
    claimPollInterval: effectivePaasPollInterval,
    includeTokenPlaceholder: true,
    maskToken: false,
  });
  const paasEnvDisplay = buildPaasEnvSnippet({
    masterApiUrl: nodeApiOrigin,
    nodeName: paasNodeName,
    region: dockerRegionArg,
    maxSlots: paasSlots,
    workerAuthToken: trimmedToken,
    claimPollInterval: effectivePaasPollInterval,
    includeTokenPlaceholder: true,
    maskToken: !showPlainToken,
  });
  const northflankAutoDeployTemplate = buildNorthflankAutoDeploySnippet();

  const smolSuggestion = suggestSmolDefaults(
    existingNodes,
    trimmedToken && issuedNodeName ? issuedNodeName : undefined,
  );
  const smolNodeName = resolvedNodeName || smolSuggestion.suggestedNodeName;
  const smolSlots =
    Number.isFinite(parsedSlots) && parsedSlots > 0
      ? Math.min(100, parsedSlots)
      : smolSuggestion.recommendedMaxSlots;
  const parsedSmolCpus = Number.parseInt(draftSmolCpus, 10);
  const effectiveSmolCpus =
    Number.isFinite(parsedSmolCpus) && parsedSmolCpus > 0
      ? Math.min(8, Math.max(1, parsedSmolCpus))
      : SMOL_DEFAULT_CPUS;
  const parsedSmolMemory = Number.parseInt(draftSmolMemoryMib, 10);
  const effectiveSmolMemory =
    Number.isFinite(parsedSmolMemory) && parsedSmolMemory >= 512
      ? Math.min(16384, parsedSmolMemory)
      : SMOL_DEFAULT_MEMORY_MIB;
  const parsedSmolPoll = Number.parseFloat(draftSmolPollInterval);
  const isCustomSmolPoll =
    draftSmolPollInterval.trim() !== "" && Number.isFinite(parsedSmolPoll) && parsedSmolPoll > 0;
  const effectiveSmolPollInterval: number | "auto" = isCustomSmolPoll
    ? Math.round(Math.min(60, Math.max(0.5, parsedSmolPoll)) * 10) / 10
    : "auto";

  const smolCopyCmd = buildSmolOneShotCommand({
    masterApiUrl: nodeApiOrigin,
    nodeName: smolNodeName,
    region: dockerRegionArg,
    maxSlots: smolSlots,
    workerAuthToken: trimmedToken,
    cpus: effectiveSmolCpus,
    memoryMib: effectiveSmolMemory,
    claimPollInterval: effectiveSmolPollInterval,
    includeTokenPlaceholder: true,
    maskToken: false,
  });
  const smolDisplayCmd = buildSmolOneShotCommand({
    masterApiUrl: nodeApiOrigin,
    nodeName: smolNodeName,
    region: dockerRegionArg,
    maxSlots: smolSlots,
    workerAuthToken: trimmedToken,
    cpus: effectiveSmolCpus,
    memoryMib: effectiveSmolMemory,
    claimPollInterval: effectiveSmolPollInterval,
    includeTokenPlaceholder: true,
    maskToken: !showPlainToken,
  });
  const smolCliInstallCmd = buildSmolCliInstallSnippet();
  const smolHostCleanCmd = buildSmolHostCleanSnippet(smolNodeName);
  const smolOps = buildSmolOpsCommands(smolNodeName);
  const smolAutoDeployCopy = buildSmolAutoDeploySnippet({
    nodeName: smolNodeName,
    workerAuthToken: trimmedToken,
    masterApiUrl: nodeApiOrigin,
    region: dockerRegionArg,
    maxSlots: smolSlots,
    cpus: effectiveSmolCpus,
    memoryMib: effectiveSmolMemory,
    maskToken: false,
  });
  const smolAutoDeployDisplay = buildSmolAutoDeploySnippet({
    nodeName: smolNodeName,
    workerAuthToken: trimmedToken,
    masterApiUrl: nodeApiOrigin,
    region: dockerRegionArg,
    maxSlots: smolSlots,
    cpus: effectiveSmolCpus,
    memoryMib: effectiveSmolMemory,
    maskToken: !showPlainToken,
  });

  const copySnippet = (key: string, text: string, okMessage: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedKey(key);
        toast.success(okMessage);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedKey((curr) => (curr === key ? null : curr));
        }, 2000);
      })
      .catch(() => toast.error("Failed to copy to clipboard."));
  };

  const renderCopyIcon = (key: string) =>
    copiedKey === key ? (
      <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
    ) : (
      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
    );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="panel-glass safe-bottom flex max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-3xl flex-col gap-0 overflow-hidden rounded-2xl border border-border-hover p-4 shadow-2xl sm:p-6 [&>button:last-child]:hidden">
        <div className="flex items-center justify-between gap-3 border-b border-border-subtle pb-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="shrink-0 rounded-xl border border-coral-border bg-coral-soft p-2 text-coral-text">
              <Terminal className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <DialogTitle className="truncate text-base font-bold sm:text-lg">
                Deploy New Edge Worker Node
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Choose a cloud host, Docker VPS, or bare Linux SSH container to attach as a worker
              </DialogDescription>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="iconSm"
            onClick={onClose}
            aria-label="Close"
            className="h-9 w-9 shrink-0 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        <Tabs
          value={setupTab}
          onValueChange={(v) => {
            const nextTab = v as SetupPlatformTab;
            setSetupTab(nextTab);
            if (!userEditedSlotsRef.current && !provisionedOnce) {
              if (nextTab === "koyeb") {
                setDraftMaxSlots(String(paasSuggestion.recommendedMaxSlots));
              } else if (nextTab === "smol") {
                setDraftMaxSlots(String(smolSuggestion.recommendedMaxSlots));
              } else if (nextTab === "docker") {
                setDraftMaxSlots(String(customMaxSlots));
              }
            }
          }}
          className="mt-4 flex min-h-0 flex-1 flex-col"
        >
          <TabsList
            aria-label="Deployment platforms"
            className="scroll-x flex h-auto w-full shrink-0 justify-start gap-2 rounded-none border-b border-border bg-transparent p-0 pb-3"
          >
            {[
              { id: "docker", label: "🐳 Docker (VPS / Codespaces / PC)" },
              { id: "linux", label: "🐚 Linux SSH / Container (No-Docker)" },
              { id: "hf", label: "🤗 Hugging Face Spaces (Free 24/7)" },
              { id: "colab", label: "🧠 Google Colab & Kaggle (30GB RAM)" },
              { id: "koyeb", label: "⚡ Northflank / Koyeb (PaaS)" },
              { id: "smol", label: "☁️ Smol Machines (Cloud MicroVM)" },
            ].map((tab) => (
              <TabsTrigger
                key={tab.id}
                value={tab.id}
                onClick={(e) =>
                  e.currentTarget.scrollIntoView({
                    block: "nearest",
                    inline: "nearest",
                  })
                }
                className="touch-44 shrink-0 whitespace-nowrap rounded-xl border border-border-subtle bg-surface-2/70 px-3 py-2 text-xs font-semibold text-muted-foreground hover:border-border-hover hover:bg-surface-2 hover:text-foreground data-[state=active]:border-primary-fill-border data-[state=active]:bg-primary-fill data-[state=active]:text-primary-fill-foreground data-[state=active]:shadow-none data-[state=active]:ring-0"
              >
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>

          <div className="mt-4 flex-1 space-y-4 overflow-y-auto pr-1">
            {/* Shared per-node token provisioning & identity settings across all platforms */}
            <div className="space-y-3">
              <div className="space-y-2 rounded-xl border border-warn/30 bg-warn/5 p-3">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="setup-worker-token" className="text-xs font-semibold text-warn">
                    🔑 WORKER_AUTH_TOKEN (per-node scoped token)
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowPlainToken(!showPlainToken)}
                    className="touch-expand flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {showPlainToken ? (
                      <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{showPlainToken ? "Hide" : "Show"}</span>
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Each node needs its own Master-issued token. Shown once; auto-renews for 90 days
                  while active and expires after 90 days of inactivity.
                </p>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    const effectiveName =
                      draftNodeName.trim() ||
                      (setupTab === "koyeb"
                        ? paasSuggestion.suggestedNodeName
                        : setupTab === "smol"
                          ? smolSuggestion.suggestedNodeName
                          : "");
                    setCustomNodeName(effectiveName);
                    setCustomNodeRegion(draftRegion);
                    setCustomMaxSlots(safeSlots);
                    onIssueToken({
                      nodeName: effectiveName,
                      region: draftRegion,
                      maxSlots: safeSlots,
                    });
                  }}
                  disabled={isProvisioningNode}
                >
                  Create node and issue token
                </Button>
                {provisionedOnce ? (
                  <p className="text-[11px] font-semibold text-warn">
                    This token will not be shown again. Save the launch command securely.
                  </p>
                ) : null}
                <div className="relative">
                  <input
                    id="setup-worker-token"
                    name="worker_auth_token"
                    type={showPlainToken ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Paste your auth token here…"
                    value={workerAuthToken}
                    onChange={(e) => setWorkerAuthToken(e.target.value)}
                    className="w-full rounded-lg border border-input bg-input-bg px-3 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 rounded-xl border border-border/60 bg-surface-2/40 p-3 sm:grid-cols-3">
                <div className="space-y-1 sm:col-span-1">
                  <label
                    htmlFor="setup-node-name"
                    className="flex items-center gap-1 text-[11px] font-semibold text-muted-foreground"
                  >
                    🖥️ Node Name
                  </label>
                  <input
                    id="setup-node-name"
                    name="node_name"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={
                      setupTab === "koyeb"
                        ? paasSuggestion.suggestedNodeName
                        : setupTab === "smol"
                          ? smolSuggestion.suggestedNodeName
                          : setupTab === "linux"
                            ? "edge-us-la-01"
                            : "edge-vps-$(hostname)-$(date +%H%M%S)"
                    }
                    value={draftNodeName}
                    onChange={(e) => setDraftNodeName(e.target.value)}
                    className="w-full rounded-lg border border-input bg-input-bg px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="setup-node-region"
                    className="flex items-center gap-1 text-[11px] font-semibold text-muted-foreground"
                  >
                    🌐 Region
                  </label>
                  <input
                    id="setup-node-region"
                    name="node_region"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="default (all channels)…"
                    value={draftRegion}
                    onChange={(e) => setDraftRegion(e.target.value)}
                    className="w-full rounded-lg border border-input bg-input-bg px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="setup-node-slots"
                    className="flex items-center gap-1 text-[11px] font-semibold text-muted-foreground"
                  >
                    ⚡ Max Slots
                  </label>
                  <input
                    id="setup-node-slots"
                    name="max_slots"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={100}
                    value={draftMaxSlots}
                    onChange={(e) => {
                      userEditedSlotsRef.current = true;
                      setDraftMaxSlots(e.target.value);
                    }}
                    onBlur={() => setDraftMaxSlots(String(safeSlots))}
                    className="w-full rounded-lg border border-input bg-input-bg px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
                <p className="text-[11px] text-muted-foreground sm:col-span-3">
                  {trimmedToken && issuedNodeName
                    ? `Active token is bound to "${issuedNodeName}" — all commands and .env blocks below are synced and ready to copy.`
                    : 'Enter Node Name / Region / Max Slots first, then click "Create node and issue token" — all 4 fields sync live into every snippet below.'}
                </p>
              </div>
            </div>

            <TabsContent value="docker" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                Run this ultra-lightweight Rust Docker container (~10MB idle RAM, bundled static
                FFmpeg 7.1) on any remote host. Recorded streams are sliced and synced directly to
                Cloud Archive.
              </p>

              <div className="terminal overflow-hidden p-4 text-success">
                <div className="data-label flex items-center justify-between gap-2 pb-2">
                  <span>1. Launch Edge Worker</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const tokenLine = trimmedToken
                        ? `  -e WORKER_AUTH_TOKEN="${trimmedToken}" \\\n`
                        : "";
                      const cmd = `docker rm -f streamkeeper-edge 2>/dev/null || true\ndocker pull ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest\ndocker run -d --name streamkeeper-edge \\\n  --restart unless-stopped \\\n  -e MASTER_API_URL="${nodeApiOrigin}" \\\n  -e NODE_NAME=${dockerNodeNameArg} \\\n  -e NODE_REGION="${dockerRegionArg}" \\\n  -e MAX_CONCURRENT_SLOTS=${safeSlots} \\\n${tokenLine}  ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest\ndocker logs -f streamkeeper-edge`;
                      copySnippet("docker-launch", cmd, "Copied Edge Worker command!");
                    }}
                    className="shrink-0 font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("docker-launch")} Copy
                  </Button>
                </div>
                <div className="scroll-x">
                  <code className="block select-all whitespace-pre text-[11px] leading-relaxed">
                    docker rm -f streamkeeper-edge 2&gt;/dev/null || true
                    <br />
                    docker pull ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest
                    <br />
                    docker run -d --name streamkeeper-edge \<br />
                    &nbsp;&nbsp;--restart unless-stopped \<br />
                    &nbsp;&nbsp;-e MASTER_API_URL="{nodeApiOrigin}" \<br />
                    &nbsp;&nbsp;-e NODE_NAME={dockerNodeNameArg} \<br />
                    &nbsp;&nbsp;-e NODE_REGION="{dockerRegionArg}" \<br />
                    &nbsp;&nbsp;-e MAX_CONCURRENT_SLOTS={safeSlots} \<br />
                    {trimmedToken ? (
                      <span className="text-warn">
                        &nbsp;&nbsp;-e WORKER_AUTH_TOKEN="
                        {showPlainToken ? trimmedToken : maskedToken}
                        " \<br />
                      </span>
                    ) : null}
                    &nbsp;&nbsp;ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest
                    <br />
                    docker logs -f streamkeeper-edge
                  </code>
                </div>
              </div>

              <div className="terminal overflow-hidden p-4 text-signal">
                <div className="data-label flex items-center justify-between gap-2 pb-2">
                  <span>2. Auto-update 24/7 (Watchtower - Recommended)</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const cmd = `docker run -d \\\n  --name watchtower \\\n  --restart unless-stopped \\\n  -e DOCKER_API_VERSION=1.44 \\\n  -v /var/run/docker.sock:/var/run/docker.sock \\\n  containrrr/watchtower \\\n  --interval 300 \\\n  --cleanup \\\n  --include-restarting \\\n  streamkeeper-edge`;
                      copySnippet(
                        "docker-watchtower",
                        `docker rm -f watchtower 2>/dev/null || true\n${cmd}`,
                        "Copied Watchtower command!",
                      );
                    }}
                    className="shrink-0 font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("docker-watchtower")} Copy
                  </Button>
                </div>
                <div className="scroll-x">
                  <code className="block whitespace-pre text-[11px] leading-relaxed">
                    docker rm -f watchtower 2&gt;/dev/null || true
                    <br />
                    docker run -d \<br />
                    &nbsp;&nbsp;--name watchtower \<br />
                    &nbsp;&nbsp;--restart unless-stopped \<br />
                    &nbsp;&nbsp;-e DOCKER_API_VERSION=1.44 \<br />
                    &nbsp;&nbsp;-v /var/run/docker.sock:/var/run/docker.sock \<br />
                    &nbsp;&nbsp;containrrr/watchtower \<br />
                    &nbsp;&nbsp;--interval 300 \<br />
                    &nbsp;&nbsp;--cleanup \<br />
                    &nbsp;&nbsp;--include-restarting \<br />
                    &nbsp;&nbsp;streamkeeper-edge
                  </code>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="linux" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                1-shot static Rust binary (~5MB) + static FFmpeg installer with zero Docker, root,
                apt, or systemd required. Ideal for SSH containers (Pterodactyl / proot / LXC),
                Oracle ARM, or bare Linux VPS; keeps scratch off tmpfs and auto-restarts.
              </p>

              <div className="rounded-xl border border-primary/20 bg-primary/5 px-3 py-2 text-[11px] text-muted-foreground">
                💡 Tip: For 2-vCPU proot / Pterodactyl containers, set 4–6 slots before issuing a
                token; native VPS/VMs can use 8–10 slots. Paste once to download, verify SHA-256,
                and run detached.
              </div>

              <div className="terminal p-4 text-success">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>1. 1-Shot Install &amp; Launch (No-Docker)</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      copySnippet("linux-oneshot", linuxCopyCmd, "Copied 1-Shot Linux SSH command!")
                    }
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("linux-oneshot")} Copy 1-Click
                  </Button>
                </div>
                <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                  {linuxDisplayCmd}
                </pre>
              </div>

              <div className="terminal p-4 text-signal">
                <div className="data-label flex flex-wrap items-center justify-between gap-2 pb-2">
                  <span>2. Quick Management CLI (copy each action separately)</span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {[
                    {
                      key: "linux-op-status",
                      cmd: linuxOps.status,
                      label: "Status",
                      hint: "sk-edge status",
                    },
                    {
                      key: "linux-op-logs",
                      cmd: linuxOps.logs,
                      label: "Live Logs",
                      hint: "sk-edge logs",
                    },
                    {
                      key: "linux-op-restart",
                      cmd: linuxOps.restart,
                      label: "Restart",
                      hint: "sk-edge restart",
                    },
                    {
                      key: "linux-op-stop",
                      cmd: linuxOps.stop,
                      label: "Graceful Stop",
                      hint: "sk-edge stop",
                    },
                  ].map((item) => (
                    <Button
                      key={item.key}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => copySnippet(item.key, item.cmd, `Copied ${item.hint}!`)}
                      className="h-auto flex-col items-start gap-0.5 border-border/70 bg-background/70 px-2.5 py-2 text-left hover:bg-accent"
                    >
                      <span className="flex w-full items-center justify-between gap-1 text-[11px] font-semibold text-foreground">
                        <span>{item.label}</span>
                        {renderCopyIcon(item.key)}
                      </span>
                      <code className="font-mono text-[10px] text-muted-foreground">
                        {item.hint}
                      </code>
                    </Button>
                  ))}
                </div>
              </div>
            </TabsContent>

            <TabsContent value="hf" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                Create a free Docker Space on Hugging Face. Each Space includes 2 CPU, 16GB RAM
                running 24/7 with zero credit card required.
              </p>

              <div className="terminal overflow-hidden p-4 text-record">
                <div className="data-label flex items-center justify-between gap-2 pb-2">
                  <span>Dockerfile</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const tokenEnv = trimmedToken
                        ? `    WORKER_AUTH_TOKEN="${trimmedToken}" \\\n`
                        : "";
                      const code = `FROM ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest\n\nENV MASTER_API_URL="${nodeApiOrigin}" \\\n${tokenEnv}    NODE_NAME="${hfNodeName}" \\\n    NODE_REGION="${hfRegion}" \\\n    MAX_CONCURRENT_SLOTS=${hfSlots}`;
                      copySnippet("hf-dockerfile", code, "Copied Dockerfile!");
                    }}
                    className="shrink-0 font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("hf-dockerfile")} Copy
                  </Button>
                </div>
                <div className="scroll-x">
                  <code className="block whitespace-pre text-[11px] leading-relaxed">
                    FROM ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest
                    <br />
                    <br />
                    ENV MASTER_API_URL="{nodeApiOrigin}" \<br />
                    {trimmedToken ? (
                      <>
                        &nbsp;&nbsp;&nbsp;&nbsp;WORKER_AUTH_TOKEN="
                        {showPlainToken ? trimmedToken : shortMaskedToken}
                        " \<br />
                      </>
                    ) : null}
                    &nbsp;&nbsp;&nbsp;&nbsp;NODE_NAME="{hfNodeName}" \<br />
                    &nbsp;&nbsp;&nbsp;&nbsp;NODE_REGION="{hfRegion}" \<br />
                    &nbsp;&nbsp;&nbsp;&nbsp;MAX_CONCURRENT_SLOTS={hfSlots}
                  </code>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="colab" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                Run directly in Google Colab or Kaggle Notebook to leverage 30GB RAM and Google
                Fiber networking.
              </p>

              <div className="terminal overflow-hidden p-4 text-success">
                <div className="data-label flex items-center justify-between gap-2 pb-2">
                  <span>1-Click Notebook (.ipynb)</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const tokenLine = trimmedToken
                        ? `os.environ["WORKER_AUTH_TOKEN"] = "${trimmedToken}"\n`
                        : "";
                      const code = `!curl -fsSL https://github.com/daihoangphuc/streamkeeper/releases/download/edge-worker-latest/streamkeeper-edge-worker-linux-amd64 -o /tmp/streamkeeper-edge-worker\n!chmod +x /tmp/streamkeeper-edge-worker\nimport os\nos.environ["MASTER_API_URL"] = "${nodeApiOrigin}"\n${tokenLine}os.environ["NODE_NAME"] = "${colabNodeName}"\nos.environ["NODE_REGION"] = "${colabRegion}"\nos.environ["MAX_CONCURRENT_SLOTS"] = "${colabSlots}"\n!/tmp/streamkeeper-edge-worker`;
                      copySnippet("colab-notebook", code, "Copied Colab code!");
                    }}
                    className="shrink-0 font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("colab-notebook")} Copy
                  </Button>
                </div>
                <div className="scroll-x">
                  <code className="block whitespace-pre text-[11px] leading-relaxed">
                    !curl -fsSL
                    https://github.com/daihoangphuc/streamkeeper/releases/download/edge-worker-latest/streamkeeper-edge-worker-linux-amd64
                    -o /tmp/streamkeeper-edge-worker
                    <br />
                    !chmod +x /tmp/streamkeeper-edge-worker
                    <br />
                    import os
                    <br />
                    os.environ["MASTER_API_URL"] = "{nodeApiOrigin}"<br />
                    {trimmedToken ? (
                      <>
                        os.environ["WORKER_AUTH_TOKEN"] = "
                        {showPlainToken ? trimmedToken : shortMaskedToken}
                        "<br />
                      </>
                    ) : null}
                    os.environ["NODE_NAME"] = "{colabNodeName}"
                    <br />
                    os.environ["NODE_REGION"] = "{colabRegion}"
                    <br />
                    os.environ["MAX_CONCURRENT_SLOTS"] = "{colabSlots}"
                    <br />
                    !/tmp/streamkeeper-edge-worker
                  </code>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="koyeb" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                Deploy 24/7 on Northflank Free (up to 2 nf-compute-20 services: 0.2 vCPU / 512MB
                RAM), Koyeb, Render, or any PaaS supporting external Docker images — zero inbound
                ports required.
              </p>

              <div className="space-y-2 rounded-xl border border-border bg-surface-2/70 p-4 text-xs">
                <div className="font-semibold text-foreground">
                  1. Service Configuration (Northflank / Koyeb / Render):
                </div>
                <ul className="list-inside list-disc space-y-1 text-[11px] text-muted-foreground">
                  <li>
                    <strong>External Image (Public):</strong>{" "}
                    <code className="font-mono text-primary">
                      ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest
                    </code>
                  </li>
                  <li>
                    <strong>Command / Entrypoint:</strong>{" "}
                    <code className="font-mono text-primary">
                      (Leave empty — built-in Rust entrypoint)
                    </code>
                  </li>
                  <li>
                    <strong>Resources &amp; Rollout:</strong> Plan nf-compute-20 (512MB, 3–6 slots),
                    Instances = 1, Rollout = Recreate, Grace period = 60s, Ports = None, Health
                    checks = 0.
                  </li>
                </ul>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/5 px-3 py-2.5 text-[11px]">
                <div className="space-y-0.5 text-muted-foreground">
                  <div className="font-semibold text-foreground">
                    {isCustomPollInterval
                      ? `⏱️ Fixed CLAIM_POLL_INTERVAL: ${effectivePaasPollInterval}s`
                      : `⏱️ Master-managed polling: auto (expected ${paasSuggestion.claimPollInterval}s)`}
                  </div>
                  <div>
                    {isCustomPollInterval
                      ? "Manual override active (Rust worker still applies ±15% jitter). Click Auto to let Master manage polling."
                      : `Detected ${paasSuggestion.paasCount} existing PaaS node(s) → Master will assign ${paasSuggestion.claimPollInterval}s (VPS/SSH 1.5s claims first) and rebalance automatically.`}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <label htmlFor="setup-paas-poll" className="sr-only">
                    CLAIM_POLL_INTERVAL
                  </label>
                  <input
                    id="setup-paas-poll"
                    name="claim_poll_interval"
                    type="number"
                    inputMode="decimal"
                    step="0.5"
                    min={0.5}
                    max={60}
                    placeholder="auto"
                    value={draftPollInterval}
                    onChange={(e) => setDraftPollInterval(e.target.value)}
                    className="w-16 rounded-md border border-input bg-input-bg px-2 py-1 font-mono text-xs tabular-nums text-foreground placeholder:text-muted-foreground hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  {isCustomPollInterval ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setDraftPollInterval("")}
                    >
                      Auto
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="terminal p-4 text-success">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>
                    2. Unified PaaS Runtime Variables (paste directly into Northflank / Koyeb Env
                    tab)
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      if (!trimmedToken) {
                        toast.warning(
                          'WORKER_AUTH_TOKEN not issued yet — click "Create node and issue token" above before pasting to PaaS.',
                        );
                      }
                      copySnippet("paas-env", paasEnvCopy, "Copied unified Runtime Variables!");
                    }}
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("paas-env")} Copy Env
                  </Button>
                </div>
                {!trimmedToken ? (
                  <p className="mb-2 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11px] font-medium text-warn">
                    ⚠️ Click &quot;Create node and issue token&quot; above first so
                    WORKER_AUTH_TOKEN is filled in automatically.
                  </p>
                ) : null}
                <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                  {paasEnvDisplay}
                </pre>
                <p className="mt-2 text-[10px] text-muted-foreground">
                  💡 Unified 10-line PaaS Docker format: SCRATCH_DIR is preconfigured in the image
                  (/tmp/streamkeeper-edge) and HLS_CONTAINER syncs automatically from Master.
                </p>
              </div>

              <div className="terminal p-4 text-signal">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>3. Auto-Redeploy via GitHub Actions (ENV_NORTHFLANK Secret)</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      copySnippet(
                        "nf-autodeploy",
                        northflankAutoDeployTemplate,
                        "Copied ENV_NORTHFLANK template!",
                      )
                    }
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("nf-autodeploy")} Copy Template
                  </Button>
                </div>
                <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                  {northflankAutoDeployTemplate}
                </pre>
                <p className="mt-2 text-[10px] text-muted-foreground">
                  Store as a single GitHub Secret named ENV_NORTHFLANK (1 line per project/team; see
                  edge-worker/northflank.env.example). Northflank RBAC role only needs Services →
                  General → Read + Update.
                </p>
              </div>
            </TabsContent>

            <TabsContent value="smol" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                Launch a hardware-isolated Cloud MicroVM on Smol Machines directly from your control
                host (0 MB RAM used locally; /tmp backed by 20 GB overlay disk). Billed per second
                on active CPU/RAM + $0.05/GB egress — automatically stops when prepaid credits reach
                $0.
              </p>

              <div className="space-y-3 rounded-xl border border-primary/25 bg-primary/5 px-3 py-2.5 text-[11px]">
                <div className="space-y-0.5 text-muted-foreground">
                  <div className="font-semibold text-foreground">
                    {isCustomSmolPoll
                      ? `⏱️ Fixed CLAIM_POLL_INTERVAL: ${effectiveSmolPollInterval}s`
                      : `🛡️ Tier-3 Overflow Polling: auto (expected ${smolSuggestion.claimPollInterval}s)`}
                  </div>
                  <div>
                    {isCustomSmolPoll
                      ? "Manual override active (Rust worker still applies ±15% jitter). Click Auto to keep Smol as Tier-3 credit-saving overflow."
                      : `Detected ${smolSuggestion.smolCount} existing Smol node(s) → Master assigns ${smolSuggestion.claimPollInterval}s (after VPS 1.5s & free PaaS 12–30s, before Main VPS 45s fallback).`}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="space-y-1">
                    <label
                      htmlFor="setup-smol-cpus"
                      className="block text-[11px] font-semibold text-foreground"
                    >
                      vCPU Cap (--cpus)
                    </label>
                    <select
                      id="setup-smol-cpus"
                      name="smol_cpus"
                      value={draftSmolCpus}
                      onChange={(e) => setDraftSmolCpus(e.target.value)}
                      className="h-8 w-full rounded-md border border-input bg-input-bg px-2 font-mono text-xs text-foreground hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <option value="1">1 vCPU</option>
                      <option value="2">2 vCPU (Recommended)</option>
                      <option value="4">4 vCPU</option>
                      <option value="8">8 vCPU (Standard Max)</option>
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="setup-smol-memory"
                      className="block text-[11px] font-semibold text-foreground"
                    >
                      RAM Cap (--memory)
                    </label>
                    <select
                      id="setup-smol-memory"
                      name="smol_memory"
                      value={draftSmolMemoryMib}
                      onChange={(e) => setDraftSmolMemoryMib(e.target.value)}
                      className="h-8 w-full rounded-md border border-input bg-input-bg px-2 font-mono text-xs text-foreground hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <option value="512">512 MiB</option>
                      <option value="1024">1024 MiB (1 GiB)</option>
                      <option value="2048">2048 MiB (2 GiB · Recommended)</option>
                      <option value="4096">4096 MiB (4 GiB)</option>
                      <option value="8192">8192 MiB (8 GiB)</option>
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="setup-smol-poll"
                      className="block text-[11px] font-semibold text-foreground"
                    >
                      Poll Interval (s)
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        id="setup-smol-poll"
                        name="smol_claim_poll_interval"
                        type="number"
                        inputMode="decimal"
                        step="0.5"
                        min={0.5}
                        max={60}
                        placeholder="auto"
                        value={draftSmolPollInterval}
                        onChange={(e) => setDraftSmolPollInterval(e.target.value)}
                        className="h-8 w-full rounded-md border border-input bg-input-bg px-2 font-mono text-xs tabular-nums text-foreground placeholder:text-muted-foreground hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                      {isCustomSmolPoll ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => setDraftSmolPollInterval("")}
                        >
                          Auto
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>

              <div className="terminal p-4 text-success">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>1. 1-Shot Cloud Deploy (Smol Machines)</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      if (!trimmedToken) {
                        toast.warning(
                          'WORKER_AUTH_TOKEN not issued yet — click "Create node and issue token" above before running deploy.',
                        );
                      }
                      copySnippet(
                        "smol-oneshot",
                        smolCopyCmd,
                        "Copied 1-Shot Smol Machines command!",
                      );
                    }}
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("smol-oneshot")} Copy 1-Click
                  </Button>
                </div>
                {!trimmedToken ? (
                  <p className="mb-2 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11px] font-medium text-warn">
                    ⚠️ Click &quot;Create node and issue token&quot; above first so
                    WORKER_AUTH_TOKEN is injected via --secret-env automatically.
                  </p>
                ) : null}
                <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                  {smolDisplayCmd}
                </pre>
                <p className="mt-2 text-[10px] text-muted-foreground">
                  💡 Uses per-node machine slug (--name) so multiple Smol nodes run side-by-side,
                  passes WORKER_AUTH_TOKEN via --secret-env (never stored on host disk), and keeps
                  ENABLE_DISTRIBUTED_EXPORT=false to avoid double egress.
                </p>
              </div>

              <div className="terminal p-4 text-signal">
                <div className="data-label flex flex-wrap items-center justify-between gap-2 pb-2">
                  <span>2. Quick Management CLI (copy each action separately)</span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                  {[
                    {
                      key: "smol-op-list",
                      cmd: smolOps.list,
                      label: "List VMs",
                      hint: "smol cloud ls",
                    },
                    {
                      key: "smol-op-ps",
                      cmd: smolOps.processes,
                      label: "Processes",
                      hint: "exec ps aux",
                    },
                    {
                      key: "smol-op-start",
                      cmd: smolOps.start,
                      label: "Start VM",
                      hint: "smol cloud start",
                    },
                    {
                      key: "smol-op-stop",
                      cmd: smolOps.stop,
                      label: "Stop VM",
                      hint: "smol cloud stop",
                    },
                    {
                      key: "smol-op-rm",
                      cmd: smolOps.remove,
                      label: "Destroy VM",
                      hint: "smol cloud rm",
                    },
                  ].map((item) => (
                    <Button
                      key={item.key}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => copySnippet(item.key, item.cmd, `Copied ${item.hint}!`)}
                      className="h-auto flex-col items-start gap-0.5 border-border/70 bg-background/70 px-2.5 py-2 text-left hover:bg-accent"
                    >
                      <span className="flex w-full items-center justify-between gap-1 text-[11px] font-semibold text-foreground">
                        <span>{item.label}</span>
                        {renderCopyIcon(item.key)}
                      </span>
                      <code className="font-mono text-[10px] text-muted-foreground">
                        {item.hint}
                      </code>
                    </Button>
                  ))}
                </div>
              </div>

              <div className="terminal p-4 text-signal">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>3. Auto-Redeploy 24/7 via GitHub Actions (ENV_SMOL Secret)</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      copySnippet(
                        "smol-autodeploy",
                        smolAutoDeployCopy,
                        "Copied ENV_SMOL template!",
                      )
                    }
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("smol-autodeploy")} Copy Template
                  </Button>
                </div>
                <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                  {smolAutoDeployDisplay}
                </pre>
                <p className="mt-2 text-[10px] text-muted-foreground">
                  Store as a single GitHub Secret named ENV_SMOL (replace &lt;SMOL_API_KEY&gt; with
                  your smk_... key from smolmachines.com/console/keys; see
                  edge-worker/smol.env.example). Auto-skips gracefully on HTTP 402 when free credit
                  runs out.
                </p>
              </div>

              <details className="rounded-xl border border-border bg-surface-2/50 px-3.5 py-2.5 text-xs">
                <summary className="cursor-pointer select-none font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  First time on this host? Install smol CLI &amp; sign in once
                </summary>
                <div className="mt-2.5 space-y-2">
                  <p className="text-[11px] text-muted-foreground">
                    Run once on any Linux/macOS host or your main VPS. When{" "}
                    <code className="font-mono text-foreground">smol auth login</code> prints an
                    activation URL, open it in your browser and click Approve.
                  </p>
                  <div className="terminal p-3 text-signal">
                    <div className="data-label flex items-center justify-between pb-1.5">
                      <span>Install smol CLI + Login</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          copySnippet(
                            "smol-cli-install",
                            smolCliInstallCmd,
                            "Copied smol CLI install commands!",
                          )
                        }
                        className="font-semibold text-primary hover:underline"
                      >
                        {renderCopyIcon("smol-cli-install")} Copy
                      </Button>
                    </div>
                    <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                      {smolCliInstallCmd}
                    </pre>
                  </div>
                </div>
              </details>

              <details className="rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs">
                <summary className="cursor-pointer select-none font-semibold text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  Uninstall &amp; clean smol CLI completely from this host
                </summary>
                <div className="mt-2.5 space-y-2">
                  <p className="text-[11px] text-muted-foreground">
                    Logs out and removes all local{" "}
                    <code className="font-mono text-foreground">smol</code> /{" "}
                    <code className="font-mono text-foreground">smolvm</code> binaries, auth
                    credentials, caches, and data directories without touching{" "}
                    <code className="font-mono text-foreground">~/.local/bin</code> in PATH. Destroy
                    any remote cloud VM first if you no longer need it.
                  </p>
                  <div className="terminal p-3 text-destructive">
                    <div className="data-label flex items-center justify-between pb-1.5">
                      <span>Full Host Cleanup (Uninstall smol CLI)</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          copySnippet(
                            "smol-host-clean",
                            smolHostCleanCmd,
                            "Copied full smol CLI uninstall command!",
                          )
                        }
                        className="font-semibold text-primary hover:underline"
                      >
                        {renderCopyIcon("smol-host-clean")} Copy
                      </Button>
                    </div>
                    <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                      {smolHostCleanCmd}
                    </pre>
                  </div>
                </div>
              </details>
            </TabsContent>
          </div>
        </Tabs>

        <div className="mt-5 flex justify-end border-t border-border-subtle pt-3">
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
