import { useEffect, useState } from "react";
import { Copy, Eye, EyeOff, Terminal, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { getNodeApiOrigin } from "@/lib/api-client";

export function NodeSetupModal({
  open,
  onClose,
  lang,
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
  onIssueToken: () => void;
}) {
  const [setupTab, setSetupTab] = useState<"docker" | "hf" | "colab" | "koyeb">("docker");
  const [showPlainToken, setShowPlainToken] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const trimmedToken = workerAuthToken.trim();
  const maskedToken = `${trimmedToken.slice(0, 8)}...${trimmedToken.slice(-6)}`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="node-setup-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 sm:p-4 backdrop-blur-md"
    >
      <div className="safe-bottom flex max-h-[calc(100dvh-1.5rem)] w-full max-w-3xl flex-col overflow-hidden overscroll-contain rounded-2xl border border-border bg-surface p-4 shadow-2xl sm:p-6">
        <div className="flex items-center justify-between gap-3 pb-4 border-b border-border">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="shrink-0 rounded-lg bg-primary/10 p-2 text-primary">
              <Terminal className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h3 id="node-setup-modal-title" className="text-base sm:text-lg font-bold truncate">
                {lang === "vi" ? "Thêm Edge Worker Node Mới" : "Deploy New Edge Worker Node"}
              </h3>
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Chọn nền tảng máy chủ đám mây miễn phí để kết nối vào cụm ghi hình phân tán"
                  : "Choose a free cloud platform to attach as a distributed recording worker"}
              </p>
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

        <div
          role="tablist"
          aria-label={lang === "vi" ? "Nền tảng triển khai" : "Deployment platforms"}
          className="scroll-x mt-4 flex shrink-0 gap-2 border-b border-border pb-3"
        >
          {[
            { id: "docker", label: "🐳 Docker (VPS / Codespaces / PC)" },
            { id: "hf", label: "🤗 Hugging Face Spaces (Free 24/7)" },
            { id: "colab", label: "🧠 Google Colab & Kaggle (30GB RAM)" },
            { id: "koyeb", label: "⚡ Koyeb & PaaS Cloud" },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={setupTab === tab.id}
              onClick={() => setSetupTab(tab.id as "docker" | "hf" | "colab" | "koyeb")}
              className={`touch-44 shrink-0 whitespace-nowrap rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                setupTab === tab.id
                  ? "bg-primary text-primary-foreground"
                  : "bg-accent/60 text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="mt-4 overflow-y-auto space-y-4 pr-1 flex-1">
          {setupTab === "docker" && (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Chạy container Docker chính thức trên bất kỳ máy chủ VPS (Codespaces, DigitalOcean, Oracle, PC ở nhà). Tự động ghi hình và đẩy thẳng về Telegram Storage."
                  : "Run this lightweight Docker container on any remote host. Recorded streams are sliced and uploaded directly to Telegram."}
              </p>

              <div className="rounded-xl border border-warn/30 bg-warn/5 p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-warn">
                    🔑{" "}
                    {lang === "vi"
                      ? "WORKER_AUTH_TOKEN (token cấp riêng theo node)"
                      : "WORKER_AUTH_TOKEN (per-node scoped token)"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowPlainToken(!showPlainToken)}
                    className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    {showPlainToken ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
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
                    ? "Mỗi node cần token riêng do Master cấp; token chỉ hiển thị một lần và hết hạn sau 90 ngày."
                    : "Each node needs its own Master-issued token. It is shown once and expires after 90 days."}
                </p>
                <Button size="sm" onClick={onIssueToken} disabled={isProvisioningNode}>
                  {lang === "vi" ? "Tạo node và cấp token riêng" : "Create node and issue token"}
                </Button>
                {provisionedOnce && (
                  <p className="text-[11px] font-semibold text-warn">
                    {lang === "vi"
                      ? "Token sẽ không hiển thị lại. Hãy lưu lệnh khởi chạy an toàn."
                      : "This token will not be shown again. Save the launch command securely."}
                  </p>
                )}
                <div className="relative">
                  <input
                    type={showPlainToken ? "text" : "password"}
                    placeholder={
                      lang === "vi" ? "Dán token vào đây…" : "Paste your auth token here…"
                    }
                    value={workerAuthToken}
                    onChange={(e) => setWorkerAuthToken(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded-xl border border-border/60 bg-surface-2/40 p-3">
                <div className="sm:col-span-1 space-y-1">
                  <label className="text-[11px] font-semibold text-muted-foreground flex items-center gap-1">
                    🖥️ {lang === "vi" ? "Tên Node (Tùy chọn)" : "Node Name"}
                  </label>
                  <input
                    type="text"
                    placeholder="edge-vps-$(hostname)-$(date +%H%M%S)"
                    value={customNodeName}
                    onChange={(e) => setCustomNodeName(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-mono text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-muted-foreground flex items-center gap-1">
                    🌐 {lang === "vi" ? "Khu vực (Region)" : "Region"}
                  </label>
                  <input
                    type="text"
                    placeholder="auto (tự detect)"
                    value={customNodeRegion}
                    onChange={(e) => setCustomNodeRegion(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-mono text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-muted-foreground flex items-center gap-1">
                    ⚡ {lang === "vi" ? "Số luồng (Slots)" : "Max Slots"}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={customMaxSlots}
                    onChange={(e) => setCustomMaxSlots(Number(e.target.value) || 10)}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-mono text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                </div>
              </div>

              <div className="terminal p-4 text-success">
                <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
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
                      const commandNodeName =
                        trimmedToken && issuedNodeName ? issuedNodeName : customNodeName.trim();
                      const nodeNameArg = commandNodeName
                        ? `"${commandNodeName}"`
                        : `"edge-vps-$(hostname)-$(date +%H%M%S)"`;
                      const regionArg = customNodeRegion.trim() || "default";
                      const slotsArg = customMaxSlots > 0 ? customMaxSlots : 10;
                      const cmd = `docker rm -f streamkeeper-edge 2>/dev/null || true\ndocker pull ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest\ndocker run -d --name streamkeeper-edge \\\n  --restart unless-stopped \\\n  -e MASTER_API_URL="${getNodeApiOrigin()}" \\\n  -e NODE_NAME=${nodeNameArg} \\\n  -e NODE_REGION="${regionArg}" \\\n  -e MAX_CONCURRENT_SLOTS=${slotsArg} \\\n${tokenLine}  ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest \\\n  python -m apps.edge_worker.main\ndocker logs -f streamkeeper-edge`;
                      void navigator.clipboard.writeText(cmd);
                      toast.success(
                        lang === "vi"
                          ? "Đã sao chép lệnh Edge Worker!"
                          : "Copied Edge Worker command!",
                      );
                    }}
                    className="text-primary hover:underline font-semibold"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />{" "}
                    {lang === "vi" ? "Sao chép 1-Click" : "Copy"}
                  </Button>
                </div>
                <code className="text-[11px] leading-relaxed block select-all">
                  docker rm -f streamkeeper-edge 2&gt;/dev/null || true
                  <br />
                  docker pull ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest
                  <br />
                  docker run -d --name streamkeeper-edge \<br />
                  &nbsp;&nbsp;--restart unless-stopped \<br />
                  &nbsp;&nbsp;-e MASTER_API_URL="{getNodeApiOrigin()}" \<br />
                  &nbsp;&nbsp;-e NODE_NAME=
                  {trimmedToken && issuedNodeName
                    ? `"${issuedNodeName}"`
                    : customNodeName.trim()
                      ? `"${customNodeName.trim()}"`
                      : '"edge-vps-$(hostname)-$(date +%H%M%S)"'}{" "}
                  \<br />
                  &nbsp;&nbsp;-e NODE_REGION="{customNodeRegion.trim() || "default"}" \<br />
                  &nbsp;&nbsp;-e MAX_CONCURRENT_SLOTS=
                  {customMaxSlots > 0 ? customMaxSlots : 10} \<br />
                  {trimmedToken && (
                    <span className="text-warn">
                      &nbsp;&nbsp;-e WORKER_AUTH_TOKEN="
                      {showPlainToken ? trimmedToken : maskedToken}
                      " \<br />
                    </span>
                  )}
                  &nbsp;&nbsp;ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest \
                  <br />
                  &nbsp;&nbsp;python -m apps.edge_worker.main
                  <br />
                  docker logs -f streamkeeper-edge
                </code>
              </div>

              <div className="terminal p-4 text-signal">
                <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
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
                      void navigator.clipboard.writeText(
                        `docker rm -f watchtower 2>/dev/null || true\n${cmd}`,
                      );
                      toast.success(
                        lang === "vi"
                          ? "Đã sao chép lệnh Watchtower!"
                          : "Copied Watchtower command!",
                      );
                    }}
                    className="text-primary hover:underline font-semibold"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />{" "}
                    {lang === "vi" ? "Sao chép" : "Copy"}
                  </Button>
                </div>
                <code className="text-[11px] leading-relaxed block">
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
          )}

          {setupTab === "hf" && (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Tạo một Space miễn phí trên Hugging Face (chọn Docker SDK). Mỗi Space được miễn phí 2 Core, 16GB RAM chạy 24/7 vĩnh viễn không cần thẻ ngân hàng!"
                  : "Create a free Docker Space on Hugging Face. Each Space includes 2 CPU, 16GB RAM running 24/7 with zero credit card required."}
              </p>

              <div className="terminal p-4 text-record">
                <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
                  <span>Nội dung file Dockerfile</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const tokenEnv = trimmedToken
                        ? `    WORKER_AUTH_TOKEN="${trimmedToken}" \\\n`
                        : "";
                      const hfNodeName =
                        (trimmedToken && issuedNodeName ? issuedNodeName : customNodeName.trim()) ||
                        `hf-worker-${Math.random().toString(36).substring(2, 6)}`;
                      const hfRegion = customNodeRegion.trim() || "hf-eu";
                      const hfSlots = customMaxSlots > 0 ? customMaxSlots : 15;
                      const code = `FROM ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest\n\nENV MASTER_API_URL="${getNodeApiOrigin()}" \\\n${tokenEnv}    NODE_NAME="${hfNodeName}" \\\n    NODE_REGION="${hfRegion}" \\\n    MAX_CONCURRENT_SLOTS=${hfSlots}\n\nCMD ["python", "-m", "apps.edge_worker.main"]`;
                      void navigator.clipboard.writeText(code);
                      toast.success(
                        lang === "vi"
                          ? "Đã sao chép Dockerfile cho Hugging Face!"
                          : "Copied Dockerfile!",
                      );
                    }}
                    className="text-primary hover:underline font-semibold"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />{" "}
                    {lang === "vi" ? "Sao chép Dockerfile" : "Copy"}
                  </Button>
                </div>
                <code className="text-[11px] leading-relaxed block">
                  FROM ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest
                  <br />
                  <br />
                  ENV MASTER_API_URL="{getNodeApiOrigin()}" \<br />
                  {trimmedToken && (
                    <>
                      &nbsp;&nbsp;&nbsp;&nbsp;WORKER_AUTH_TOKEN="
                      {showPlainToken ? trimmedToken : `${trimmedToken.slice(0, 8)}...`}
                      " \<br />
                    </>
                  )}
                  &nbsp;&nbsp;&nbsp;&nbsp;NODE_NAME="hf-worker-eu" \<br />
                  &nbsp;&nbsp;&nbsp;&nbsp;NODE_REGION="hf-eu" \<br />
                  &nbsp;&nbsp;&nbsp;&nbsp;MAX_CONCURRENT_SLOTS=15
                  <br />
                  <br />
                  CMD ["python", "-m", "apps.edge_worker.main"]
                </code>
              </div>
            </div>
          )}

          {setupTab === "colab" && (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Chạy trên Google Colab hoặc Kaggle Notebook để tận dụng RAM 12GB - 30GB và mạng Google Fiber 1Gbps miễn phí!"
                  : "Run directly in Google Colab or Kaggle Notebook to leverage 30GB RAM and Google Fiber networking."}
              </p>

              <div className="terminal p-4 text-success">
                <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
                  <span>Mã Notebook 1-Click (.ipynb)</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const tokenLine = trimmedToken
                        ? `os.environ["WORKER_AUTH_TOKEN"] = "${trimmedToken}"\n`
                        : "";
                      const nodeName =
                        (trimmedToken && issuedNodeName ? issuedNodeName : customNodeName.trim()) ||
                        "colab-worker";
                      const region = customNodeRegion.trim() || "us";
                      const slots = customMaxSlots > 0 ? customMaxSlots : 20;
                      const code = `!pip install httpx psutil\n!git clone --depth 1 https://github.com/daihoangphuc/streamkeeper.git /tmp/sk\n%cd /tmp/sk/backend\n!pip install -e .\nimport os\nos.environ["MASTER_API_URL"] = "${getNodeApiOrigin()}"\n${tokenLine}os.environ["NODE_NAME"] = "${nodeName}"\nos.environ["NODE_REGION"] = "${region}"\nos.environ["MAX_CONCURRENT_SLOTS"] = "${slots}"\n!python -m apps.edge_worker.main`;
                      void navigator.clipboard.writeText(code);
                      toast.success(lang === "vi" ? "Đã sao chép mã Colab!" : "Copied Colab code!");
                    }}
                    className="text-primary hover:underline font-semibold"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />{" "}
                    {lang === "vi" ? "Sao chép mã Colab" : "Copy"}
                  </Button>
                </div>
                <code className="text-[11px] leading-relaxed block">
                  !pip install httpx psutil
                  <br />
                  !git clone --depth 1 https://github.com/daihoangphuc/streamkeeper.git /tmp/sk
                  <br />
                  %cd /tmp/sk/backend
                  <br />
                  !pip install -e .<br />
                  import os
                  <br />
                  os.environ["MASTER_API_URL"] = "{getNodeApiOrigin()}"<br />
                  {trimmedToken && (
                    <>
                      os.environ["WORKER_AUTH_TOKEN"] = "
                      {showPlainToken ? trimmedToken : `${trimmedToken.slice(0, 8)}...`}
                      "<br />
                    </>
                  )}
                  os.environ["NODE_NAME"] = "colab-worker-fast"
                  <br />
                  os.environ["NODE_REGION"] = "us"
                  <br />
                  os.environ["MAX_CONCURRENT_SLOTS"] = "20"
                  <br />
                  !python -m apps.edge_worker.main
                </code>
              </div>
            </div>
          )}

          {setupTab === "koyeb" && (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Triển khai miễn phí 24/7 trên Koyeb, Render hoặc bất kỳ nền tảng PaaS nào hỗ trợ Docker Container."
                  : "Deploy for free on Koyeb, Render, or any PaaS container platform."}
              </p>

              <div className="rounded-xl border border-border bg-surface-2/70 p-4 text-xs space-y-2">
                <div className="font-semibold text-foreground">
                  {lang === "vi"
                    ? "Cấu hình Service trên Koyeb / Render:"
                    : "Configuration for Koyeb / Render:"}
                </div>
                <ul className="list-disc list-inside space-y-1 text-muted-foreground text-[11px]">
                  <li>
                    <strong>Image:</strong>{" "}
                    <code className="text-primary font-mono">
                      ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest
                    </code>
                  </li>
                  <li>
                    <strong>Command / Entrypoint:</strong>{" "}
                    <code className="text-primary font-mono">python -m apps.edge_worker.main</code>
                  </li>
                  <li>
                    <strong>Environment Variable 1:</strong>{" "}
                    <code className="font-mono">MASTER_API_URL={getNodeApiOrigin()}</code>
                  </li>
                  <li>
                    <strong>Environment Variable 2:</strong>{" "}
                    <code className="font-mono">MAX_CONCURRENT_SLOTS=10</code>
                  </li>
                  {trimmedToken && (
                    <li>
                      <strong>Environment Variable 3:</strong>{" "}
                      <code className="font-mono">
                        WORKER_AUTH_TOKEN=
                        {showPlainToken ? trimmedToken : `${trimmedToken.slice(0, 8)}...`}
                      </code>
                    </li>
                  )}
                </ul>
              </div>
            </div>
          )}
        </div>

        <div className="mt-5 flex justify-end border-t border-border pt-3">
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            {lang === "vi" ? "Đóng" : "Close"}
          </Button>
        </div>
      </div>
    </div>
  );
}
