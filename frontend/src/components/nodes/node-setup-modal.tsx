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
  getEdgeInstallScriptUrl,
  maskWorkerToken,
  suggestPaasDefaults,
  type FleetNodeIdentity,
} from "@/lib/node-deploy-commands";

type SetupPlatformTab = "docker" | "linux" | "hf" | "colab" | "koyeb";

export function NodeSetupModal({
  open,
  onClose,
  lang,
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
  lang: string;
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
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const userEditedSlotsRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) return;
    setDraftNodeName(customNodeName);
    setDraftRegion(customNodeRegion);
    setDraftMaxSlots(String(customMaxSlots));
    setDraftPollInterval("");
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
      .catch(() =>
        toast.error(
          lang === "vi" ? "Không thể sao chép vào bộ nhớ tạm." : "Failed to copy to clipboard.",
        ),
      );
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
      <DialogContent className="safe-bottom flex max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-3xl flex-col gap-0 overflow-hidden rounded-2xl border border-border bg-surface p-4 shadow-2xl sm:p-6 [&>button:last-child]:hidden">
        <div className="flex items-center justify-between gap-3 border-b border-border pb-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="shrink-0 rounded-lg bg-primary/10 p-2 text-primary">
              <Terminal className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <DialogTitle className="truncate text-base font-bold sm:text-lg">
                {lang === "vi" ? "Thêm Edge Worker Node Mới" : "Deploy New Edge Worker Node"}
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Chọn nền tảng máy chủ hoặc container SSH để kết nối vào cụm ghi hình phân tán"
                  : "Choose a cloud host, Docker VPS, or bare Linux SSH container to attach as a worker"}
              </DialogDescription>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="iconSm"
            onClick={onClose}
            aria-label={lang === "vi" ? "Đóng" : "Close"}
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
              } else if (nextTab === "docker") {
                setDraftMaxSlots(String(customMaxSlots));
              }
            }
          }}
          className="mt-4 flex min-h-0 flex-1 flex-col"
        >
          <TabsList
            aria-label={lang === "vi" ? "Nền tảng triển khai" : "Deployment platforms"}
            className="scroll-x flex h-auto w-full shrink-0 justify-start gap-2 rounded-none border-b border-border bg-transparent p-0 pb-3"
          >
            {[
              { id: "docker", label: "🐳 Docker (VPS / Codespaces / PC)" },
              { id: "linux", label: "🐚 Linux SSH / Container (No-Docker)" },
              { id: "hf", label: "🤗 Hugging Face Spaces (Free 24/7)" },
              { id: "colab", label: "🧠 Google Colab & Kaggle (30GB RAM)" },
              { id: "koyeb", label: "⚡ Northflank / Koyeb (PaaS)" },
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
                className="touch-44 shrink-0 whitespace-nowrap rounded-lg border border-transparent bg-accent/60 px-3 py-2 text-xs font-semibold text-muted-foreground hover:bg-accent hover:text-foreground data-[state=active]:border-primary data-[state=active]:bg-primary data-[state=active]:text-primary-foreground"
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
                    🔑{" "}
                    {lang === "vi"
                      ? "WORKER_AUTH_TOKEN (token cấp riêng theo node)"
                      : "WORKER_AUTH_TOKEN (per-node scoped token)"}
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
                    <span>
                      {showPlainToken
                        ? lang === "vi"
                          ? "Ẩn token"
                          : "Hide"
                        : lang === "vi"
                          ? "Hiện token"
                          : "Show"}
                    </span>
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {lang === "vi"
                    ? "Mỗi node cần token riêng do Master cấp; token chỉ hiển thị một lần, tự gia hạn 90 ngày khi node còn hoạt động và hết hạn sau 90 ngày ngưng hoạt động."
                    : "Each node needs its own Master-issued token. Shown once; auto-renews for 90 days while active and expires after 90 days of inactivity."}
                </p>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    const effectiveName =
                      draftNodeName.trim() ||
                      (setupTab === "koyeb" ? paasSuggestion.suggestedNodeName : "");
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
                  {lang === "vi" ? "Tạo node và cấp token riêng" : "Create node and issue token"}
                </Button>
                {provisionedOnce ? (
                  <p className="text-[11px] font-semibold text-warn">
                    {lang === "vi"
                      ? "Token sẽ không hiển thị lại. Hãy lưu lệnh khởi chạy an toàn."
                      : "This token will not be shown again. Save the launch command securely."}
                  </p>
                ) : null}
                <div className="relative">
                  <input
                    id="setup-worker-token"
                    name="worker_auth_token"
                    type={showPlainToken ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={
                      lang === "vi" ? "Dán token vào đây…" : "Paste your auth token here…"
                    }
                    value={workerAuthToken}
                    onChange={(e) => setWorkerAuthToken(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-3 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 rounded-xl border border-border/60 bg-surface-2/40 p-3 sm:grid-cols-3">
                <div className="space-y-1 sm:col-span-1">
                  <label
                    htmlFor="setup-node-name"
                    className="flex items-center gap-1 text-[11px] font-semibold text-muted-foreground"
                  >
                    🖥️ {lang === "vi" ? "Tên Node (Tùy chọn)" : "Node Name"}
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
                        : setupTab === "linux"
                          ? "edge-us-la-01"
                          : "edge-vps-$(hostname)-$(date +%H%M%S)"
                    }
                    value={draftNodeName}
                    onChange={(e) => setDraftNodeName(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="setup-node-region"
                    className="flex items-center gap-1 text-[11px] font-semibold text-muted-foreground"
                  >
                    🌐 {lang === "vi" ? "Khu vực (Region)" : "Region"}
                  </label>
                  <input
                    id="setup-node-region"
                    name="node_region"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="default (nhận mọi kênh)…"
                    value={draftRegion}
                    onChange={(e) => setDraftRegion(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="setup-node-slots"
                    className="flex items-center gap-1 text-[11px] font-semibold text-muted-foreground"
                  >
                    ⚡ {lang === "vi" ? "Số luồng (Slots)" : "Max Slots"}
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
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
                <p className="text-[11px] text-muted-foreground sm:col-span-3">
                  {trimmedToken && issuedNodeName
                    ? lang === "vi"
                      ? `Token hiện tại gắn cố định với node "${issuedNodeName}" — mọi lệnh và bộ .env bên dưới đã tự đồng bộ sẵn sàng để sao chép.`
                      : `Active token is bound to "${issuedNodeName}" — all commands and .env blocks below are synced and ready to copy.`
                    : lang === "vi"
                      ? 'Nhập Tên Node / Khu vực / Số luồng trước rồi bấm "Tạo node và cấp token riêng" — cả 4 giá trị sẽ tự điền đồng bộ vào khối lệnh / .env bên dưới.'
                      : 'Enter Node Name / Region / Max Slots first, then click "Create node and issue token" — all 4 fields sync live into every snippet below.'}
                </p>
              </div>
            </div>

            <TabsContent value="docker" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Chạy container Docker Rust siêu nhẹ (~10MB RAM idle, tích hợp sẵn FFmpeg 7.1) trên bất kỳ máy chủ VPS (Codespaces, DigitalOcean, Oracle, PC ở nhà). Tự động ghi hình và đồng bộ thẳng về Cloud Archive."
                  : "Run this ultra-lightweight Rust Docker container (~10MB idle RAM, bundled static FFmpeg 7.1) on any remote host. Recorded streams are sliced and synced directly to Cloud Archive."}
              </p>

              <div className="terminal p-4 text-success">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>
                    1. {lang === "vi" ? "Lệnh khởi chạy Edge Worker" : "Launch Edge Worker"}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const tokenLine = trimmedToken
                        ? `  -e WORKER_AUTH_TOKEN="${trimmedToken}" \\\n`
                        : "";
                      const cmd = `docker rm -f streamkeeper-edge 2>/dev/null || true\ndocker pull ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest\ndocker run -d --name streamkeeper-edge \\\n  --restart unless-stopped \\\n  -e MASTER_API_URL="${nodeApiOrigin}" \\\n  -e NODE_NAME=${dockerNodeNameArg} \\\n  -e NODE_REGION="${dockerRegionArg}" \\\n  -e MAX_CONCURRENT_SLOTS=${safeSlots} \\\n${tokenLine}  ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest\ndocker logs -f streamkeeper-edge`;
                      copySnippet(
                        "docker-launch",
                        cmd,
                        lang === "vi"
                          ? "Đã sao chép lệnh Edge Worker!"
                          : "Copied Edge Worker command!",
                      );
                    }}
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("docker-launch")} {lang === "vi" ? "Sao chép 1-Click" : "Copy"}
                  </Button>
                </div>
                <code className="block select-all text-[11px] leading-relaxed">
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

              <div className="terminal p-4 text-signal">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>
                    2.{" "}
                    {lang === "vi"
                      ? "Tự động cập nhật 24/7 (Watchtower - Khuyên dùng)"
                      : "Auto-update 24/7 (Watchtower - Recommended)"}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const cmd = `docker run -d \\\n  --name watchtower \\\n  --restart unless-stopped \\\n  -e DOCKER_API_VERSION=1.44 \\\n  -v /var/run/docker.sock:/var/run/docker.sock \\\n  containrrr/watchtower \\\n  --interval 300 \\\n  --cleanup \\\n  --include-restarting \\\n  streamkeeper-edge`;
                      copySnippet(
                        "docker-watchtower",
                        `docker rm -f watchtower 2>/dev/null || true\n${cmd}`,
                        lang === "vi"
                          ? "Đã sao chép lệnh Watchtower!"
                          : "Copied Watchtower command!",
                      );
                    }}
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("docker-watchtower")} {lang === "vi" ? "Sao chép" : "Copy"}
                  </Button>
                </div>
                <code className="block text-[11px] leading-relaxed">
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
            </TabsContent>

            <TabsContent value="linux" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Cài đặt và chạy 1-Shot binary Rust tĩnh (~5MB) kèm static FFmpeg — không cần Docker, không cần quyền root, không cần apt hay systemd. Tối ưu cho SSH container (Pterodactyl / proot / LXC), Oracle ARM hoặc VPS tối giản; tự tránh /tmp tmpfs và tự khởi động lại."
                  : "1-shot static Rust binary (~5MB) + static FFmpeg installer with zero Docker, root, apt, or systemd required. Ideal for SSH containers (Pterodactyl / proot / LXC), Oracle ARM, or bare Linux VPS; keeps scratch off tmpfs and auto-restarts."}
              </p>

              <div className="rounded-xl border border-primary/20 bg-primary/5 px-3 py-2 text-[11px] text-muted-foreground">
                {lang === "vi"
                  ? "💡 Gợi ý: Với container proot / Pterodactyl 2 vCPU, đặt 4–6 slots trước khi bấm Tạo node; VPS/VM thường có thể đặt 8–10 slots. Dán lệnh 1 lần là tự tải, xác minh SHA-256 và chạy nền ngay."
                  : "💡 Tip: For 2-vCPU proot / Pterodactyl containers, set 4–6 slots before issuing a token; native VPS/VMs can use 8–10 slots. Paste once to download, verify SHA-256, and run detached."}
              </div>

              <div className="terminal p-4 text-success">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>
                    1.{" "}
                    {lang === "vi"
                      ? "Lệnh cài đặt & chạy nền 1-Shot (No-Docker)"
                      : "1-Shot Install & Launch (No-Docker)"}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      copySnippet(
                        "linux-oneshot",
                        linuxCopyCmd,
                        lang === "vi"
                          ? "Đã sao chép lệnh 1-Shot Linux SSH!"
                          : "Copied 1-Shot Linux SSH command!",
                      )
                    }
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("linux-oneshot")}{" "}
                    {lang === "vi" ? "Sao chép 1-Click" : "Copy 1-Click"}
                  </Button>
                </div>
                <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                  {linuxDisplayCmd}
                </pre>
              </div>

              <div className="terminal p-4 text-signal">
                <div className="data-label flex flex-wrap items-center justify-between gap-2 pb-2">
                  <span>
                    2.{" "}
                    {lang === "vi"
                      ? "Quản lý nhanh sau khi cài (bấm từng nút để sao chép riêng)"
                      : "Quick Management CLI (copy each action separately)"}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {[
                    {
                      key: "linux-op-status",
                      cmd: linuxOps.status,
                      label: lang === "vi" ? "Trạng thái" : "Status",
                      hint: "sk-edge status",
                    },
                    {
                      key: "linux-op-logs",
                      cmd: linuxOps.logs,
                      label: lang === "vi" ? "Xem log" : "Live Logs",
                      hint: "sk-edge logs",
                    },
                    {
                      key: "linux-op-restart",
                      cmd: linuxOps.restart,
                      label: lang === "vi" ? "Khởi động lại" : "Restart",
                      hint: "sk-edge restart",
                    },
                    {
                      key: "linux-op-stop",
                      cmd: linuxOps.stop,
                      label: lang === "vi" ? "Dừng an toàn" : "Graceful Stop",
                      hint: "sk-edge stop",
                    },
                  ].map((item) => (
                    <Button
                      key={item.key}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        copySnippet(
                          item.key,
                          item.cmd,
                          lang === "vi" ? `Đã sao chép lệnh ${item.hint}!` : `Copied ${item.hint}!`,
                        )
                      }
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
                {lang === "vi"
                  ? "Tạo một Space miễn phí trên Hugging Face (chọn Docker SDK). Mỗi Space được miễn phí 2 Core, 16GB RAM chạy 24/7 vĩnh viễn không cần thẻ ngân hàng!"
                  : "Create a free Docker Space on Hugging Face. Each Space includes 2 CPU, 16GB RAM running 24/7 with zero credit card required."}
              </p>

              <div className="terminal p-4 text-record">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>{lang === "vi" ? "Nội dung file Dockerfile" : "Dockerfile"}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const tokenEnv = trimmedToken
                        ? `    WORKER_AUTH_TOKEN="${trimmedToken}" \\\n`
                        : "";
                      const code = `FROM ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest\n\nENV MASTER_API_URL="${nodeApiOrigin}" \\\n${tokenEnv}    NODE_NAME="${hfNodeName}" \\\n    NODE_REGION="${hfRegion}" \\\n    MAX_CONCURRENT_SLOTS=${hfSlots}`;
                      copySnippet(
                        "hf-dockerfile",
                        code,
                        lang === "vi"
                          ? "Đã sao chép Dockerfile cho Hugging Face!"
                          : "Copied Dockerfile!",
                      );
                    }}
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("hf-dockerfile")}{" "}
                    {lang === "vi" ? "Sao chép Dockerfile" : "Copy"}
                  </Button>
                </div>
                <code className="block text-[11px] leading-relaxed">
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
            </TabsContent>

            <TabsContent value="colab" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Chạy trên Google Colab hoặc Kaggle Notebook để tận dụng RAM 12GB - 30GB và mạng Google Fiber 1Gbps miễn phí!"
                  : "Run directly in Google Colab or Kaggle Notebook to leverage 30GB RAM and Google Fiber networking."}
              </p>

              <div className="terminal p-4 text-success">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>
                    {lang === "vi" ? "Mã Notebook 1-Click (.ipynb)" : "1-Click Notebook (.ipynb)"}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const tokenLine = trimmedToken
                        ? `os.environ["WORKER_AUTH_TOKEN"] = "${trimmedToken}"\n`
                        : "";
                      const code = `!curl -fsSL https://github.com/daihoangphuc/streamkeeper/releases/download/edge-worker-latest/streamkeeper-edge-worker-linux-amd64 -o /tmp/streamkeeper-edge-worker\n!chmod +x /tmp/streamkeeper-edge-worker\nimport os\nos.environ["MASTER_API_URL"] = "${nodeApiOrigin}"\n${tokenLine}os.environ["NODE_NAME"] = "${colabNodeName}"\nos.environ["NODE_REGION"] = "${colabRegion}"\nos.environ["MAX_CONCURRENT_SLOTS"] = "${colabSlots}"\n!/tmp/streamkeeper-edge-worker`;
                      copySnippet(
                        "colab-notebook",
                        code,
                        lang === "vi" ? "Đã sao chép mã Colab!" : "Copied Colab code!",
                      );
                    }}
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("colab-notebook")}{" "}
                    {lang === "vi" ? "Sao chép mã Colab" : "Copy"}
                  </Button>
                </div>
                <code className="block text-[11px] leading-relaxed">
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
            </TabsContent>

            <TabsContent value="koyeb" className="mt-0 space-y-3">
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Triển khai 24/7 trên Northflank Free (tối đa 2 services nf-compute-20: 0.2 vCPU / 512MB RAM), Koyeb, Render hoặc bất kỳ PaaS hỗ trợ External Docker Image nào — không cần mở port."
                  : "Deploy 24/7 on Northflank Free (up to 2 nf-compute-20 services: 0.2 vCPU / 512MB RAM), Koyeb, Render, or any PaaS supporting external Docker images — zero inbound ports required."}
              </p>

              <div className="space-y-2 rounded-xl border border-border bg-surface-2/70 p-4 text-xs">
                <div className="font-semibold text-foreground">
                  {lang === "vi"
                    ? "1. Cấu hình Service (Northflank / Koyeb / Render):"
                    : "1. Service Configuration (Northflank / Koyeb / Render):"}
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
                      {lang === "vi"
                        ? "(Để trống — dùng Rust entrypoint mặc định)"
                        : "(Leave empty — built-in Rust entrypoint)"}
                    </code>
                  </li>
                  <li>
                    <strong>
                      {lang === "vi" ? "Tài nguyên & Triển khai:" : "Resources & Rollout:"}
                    </strong>{" "}
                    {lang === "vi"
                      ? "Plan nf-compute-20 (512MB, 3–6 slots), Instances = 1, Pod rollout = Recreate, Grace period = 60s, Ports = Không mở port, Health checks = 0."
                      : "Plan nf-compute-20 (512MB, 3–6 slots), Instances = 1, Rollout = Recreate, Grace period = 60s, Ports = None, Health checks = 0."}
                  </li>
                </ul>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/5 px-3 py-2.5 text-[11px]">
                <div className="space-y-0.5 text-muted-foreground">
                  <div className="font-semibold text-foreground">
                    {isCustomPollInterval
                      ? lang === "vi"
                        ? `⏱️ CLAIM_POLL_INTERVAL cố định: ${effectivePaasPollInterval}s`
                        : `⏱️ Fixed CLAIM_POLL_INTERVAL: ${effectivePaasPollInterval}s`
                      : lang === "vi"
                        ? `⏱️ Tự động điều phối từ Master: auto (dự kiến ${paasSuggestion.claimPollInterval}s)`
                        : `⏱️ Master-managed polling: auto (expected ${paasSuggestion.claimPollInterval}s)`}
                  </div>
                  <div>
                    {isCustomPollInterval
                      ? lang === "vi"
                        ? "Đang ép cứng giá trị thủ công (Rust worker vẫn tự thêm jitter ±15%). Bấm Tự động để giao Master điều phối."
                        : "Manual override active (Rust worker still applies ±15% jitter). Click Auto to let Master manage polling."
                      : lang === "vi"
                        ? `Cụm đang có ${paasSuggestion.paasCount} PaaS node → Master tự gán ${paasSuggestion.claimPollInterval}s (VPS/SSH 1.5s luôn nhận trước) và tự co giãn khi thêm/xóa node.`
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
                    className="w-16 rounded-md border border-border bg-background px-2 py-1 font-mono text-xs tabular-nums text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  {isCustomPollInterval ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setDraftPollInterval("")}
                    >
                      {lang === "vi" ? "Tự động" : "Auto"}
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="terminal p-4 text-success">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>
                    2.{" "}
                    {lang === "vi"
                      ? "Runtime Variables chuẩn PaaS (dán thẳng vào tab Env của Northflank / Koyeb)"
                      : "Unified PaaS Runtime Variables (paste directly into Northflank / Koyeb Env tab)"}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      if (!trimmedToken) {
                        toast.warning(
                          lang === "vi"
                            ? 'Bạn chưa cấp WORKER_AUTH_TOKEN — hãy bấm "Tạo node và cấp token riêng" ở trên trước khi dán lên PaaS.'
                            : 'WORKER_AUTH_TOKEN not issued yet — click "Create node and issue token" above before pasting to PaaS.',
                        );
                      }
                      copySnippet(
                        "paas-env",
                        paasEnvCopy,
                        lang === "vi"
                          ? "Đã sao chép bộ Runtime Variables chuẩn!"
                          : "Copied unified Runtime Variables!",
                      );
                    }}
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("paas-env")} {lang === "vi" ? "Sao chép Env" : "Copy Env"}
                  </Button>
                </div>
                {!trimmedToken ? (
                  <p className="mb-2 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11px] font-medium text-warn">
                    {lang === "vi"
                      ? '⚠️ Hãy bấm nút "Tạo node và cấp token riêng" ở trên để tự điền WORKER_AUTH_TOKEN thật trước khi sao chép.'
                      : '⚠️ Click "Create node and issue token" above first so WORKER_AUTH_TOKEN is filled in automatically.'}
                  </p>
                ) : null}
                <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                  {paasEnvDisplay}
                </pre>
                <p className="mt-2 text-[10px] text-muted-foreground">
                  {lang === "vi"
                    ? "💡 Bộ chuẩn 10 dòng dùng chung cho mọi PaaS Docker: SCRATCH_DIR đã cố định sẵn trong image (/tmp/streamkeeper-edge, không dán đường dẫn /home/container của Enzonic) và HLS_CONTAINER tự đồng bộ từ Master."
                    : "💡 Unified 10-line PaaS Docker format: SCRATCH_DIR is preconfigured in the image (/tmp/streamkeeper-edge) and HLS_CONTAINER syncs automatically from Master."}
                </p>
              </div>

              <div className="terminal p-4 text-signal">
                <div className="data-label flex items-center justify-between pb-2">
                  <span>
                    3.{" "}
                    {lang === "vi"
                      ? "Tự động cập nhật từ GitHub Actions (Secret ENV_NORTHFLANK)"
                      : "Auto-Redeploy via GitHub Actions (ENV_NORTHFLANK Secret)"}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      copySnippet(
                        "nf-autodeploy",
                        northflankAutoDeployTemplate,
                        lang === "vi"
                          ? "Đã sao chép mẫu ENV_NORTHFLANK!"
                          : "Copied ENV_NORTHFLANK template!",
                      )
                    }
                    className="font-semibold text-primary hover:underline"
                  >
                    {renderCopyIcon("nf-autodeploy")}{" "}
                    {lang === "vi" ? "Sao chép mẫu" : "Copy Template"}
                  </Button>
                </div>
                <pre className="select-all whitespace-pre-wrap text-[11px] leading-relaxed">
                  {northflankAutoDeployTemplate}
                </pre>
                <p className="mt-2 text-[10px] text-muted-foreground">
                  {lang === "vi"
                    ? "Thêm 1 GitHub Secret tên ENV_NORTHFLANK (hỗ trợ nhiều dòng cho nhiều project/team; xem mẫu chi tiết tại edge-worker/northflank.env.example). Role Northflank chỉ cần quyền Services → General → Read + Update."
                    : "Store as a single GitHub Secret named ENV_NORTHFLANK (1 line per project/team; see edge-worker/northflank.env.example). Northflank RBAC role only needs Services → General → Read + Update."}
                </p>
              </div>
            </TabsContent>
          </div>
        </Tabs>

        <div className="mt-5 flex justify-end border-t border-border pt-3">
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            {lang === "vi" ? "Đóng" : "Close"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
