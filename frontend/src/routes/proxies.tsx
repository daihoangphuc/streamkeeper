import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  ShieldCheck,
  Zap,
  Activity,
  Plus,
  Trash2,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Clock,
  Sparkles,
  Layers,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { getLang } from "@/lib/i18n";
import { apiKeyStore } from "@/lib/api-key-store";

export const Route = createFileRoute("/proxies")({
  component: ProxiesRoute,
});

interface ProxyItem {
  url: string;
  protocol: string;
  host: string;
  port: number;
  status: "healthy" | "cooldown" | "dead";
  latency_ms: number;
  success_count: number;
  failure_count: number;
  reputation_score: number;
  is_available: boolean;
  cooldown_remaining_seconds: number;
  last_error: string | null;
  region: string | null;
}

interface ProxyPoolResponse {
  total_count: number;
  available_count: number;
  strategy: string;
  proxies: ProxyItem[];
}

function ProxiesRoute() {
  const lang = getLang();
  const queryClient = useQueryClient();
  const [newProxiesText, setNewProxiesText] = useState("");
  const [showAddModal, setShowAddModal] = useState(false);

  const { data, isLoading, refetch, isFetching } = useQuery<ProxyPoolResponse>({
    queryKey: ["proxy-pool"],
    queryFn: async () => {
      const apiKey = apiKeyStore.getSnapshot();
      const res = await fetch("/api/v1/proxies", {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) throw new Error("Failed to load proxies");
      return res.json();
    },
    refetchInterval: 10000,
  });

  const { data: captchaStatus, refetch: refetchCaptcha, isFetching: isTestingCaptcha } = useQuery({
    queryKey: ["captcha-status"],
    queryFn: async () => {
      const apiKey = apiKeyStore.getSnapshot();
      const res = await fetch("/api/v1/captcha/test", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) return { status: "not_configured", message: "Failed to test" };
      return res.json();
    },
  });

  const testProxiesMutation = useMutation({
    mutationFn: async () => {
      const apiKey = apiKeyStore.getSnapshot();
      const res = await fetch("/api/v1/proxies/test", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) throw new Error("Failed to test proxies");
      return res.json();
    },
    onSuccess: (data) => {
      toast.success(
        lang === "vi"
          ? `Đã test ${data.total} proxy (${data.healthy_count} hoạt động tốt)`
          : `Tested ${data.total} proxies (${data.healthy_count} healthy)`,
      );
      void queryClient.invalidateQueries({ queryKey: ["proxy-pool"] });
    },
    onError: (err: Error) => {
      toast.error(err.message);
    },
  });

  const addProxiesMutation = useMutation({
    mutationFn: async (proxies: string[]) => {
      const apiKey = apiKeyStore.getSnapshot();
      const res = await fetch("/api/v1/proxies", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ proxies }),
      });
      if (!res.ok) throw new Error("Failed to add proxies");
      return res.json();
    },
    onSuccess: (data) => {
      toast.success(lang === "vi" ? `Đã thêm ${data.added_count} proxy` : `Added ${data.added_count} proxies`);
      setNewProxiesText("");
      setShowAddModal(false);
      void queryClient.invalidateQueries({ queryKey: ["proxy-pool"] });
    },
    onError: (err: Error) => {
      toast.error(err.message);
    },
  });

  const deleteProxyMutation = useMutation({
    mutationFn: async (url: string) => {
      const apiKey = apiKeyStore.getSnapshot();
      const res = await fetch("/api/v1/proxies", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) throw new Error("Failed to remove proxy");
      return res.json();
    },
    onSuccess: () => {
      toast.success(lang === "vi" ? "Đã xóa proxy" : "Proxy removed");
      void queryClient.invalidateQueries({ queryKey: ["proxy-pool"] });
    },
    onError: (err: Error) => {
      toast.error(err.message);
    },
  });

  const proxies = data?.proxies || [];
  const healthyCount = proxies.filter((p) => p.status === "healthy").length;
  const cooldownCount = proxies.filter((p) => p.status === "cooldown").length;
  const deadCount = proxies.filter((p) => p.status === "dead").length;

  return (
    <div className="space-y-6 p-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">
            {lang === "vi" ? "Smart Proxy Pool & Anti-Bot" : "Smart Proxy Pool & Anti-Bot"}
          </h1>
          <p className="text-sm text-muted-foreground">
            {lang === "vi"
              ? "Hệ thống xoay vòng proxy thông minh, tự động cách ly IP bị 403/429 và giải Captcha"
              : "Defensive proxy rotation, cooldown isolation on 403/429, and automated Captcha solver"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => testProxiesMutation.mutate()}
            disabled={testProxiesMutation.isPending || proxies.length === 0}
            className="inline-flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm font-medium hover:bg-accent disabled:opacity-50"
          >
            <Zap className={`h-4 w-4 text-amber-500 ${testProxiesMutation.isPending ? "animate-spin" : ""}`} />
            {lang === "vi" ? "Test Ping & Latency" : "Test Ping All"}
          </button>
          <button
            onClick={() => setShowAddModal(true)}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:brightness-110"
          >
            <Plus className="h-4 w-4" />
            {lang === "vi" ? "Thêm Proxy" : "Add Proxies"}
          </button>
        </div>
      </div>

      {/* Overview Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-surface p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-semibold uppercase tracking-wider">
              {lang === "vi" ? "Tổng Proxy Trong Pool" : "Total Proxies"}
            </span>
            <Layers className="h-5 w-5 text-blue-500" />
          </div>
          <div className="mt-2 text-3xl font-extrabold">{data?.total_count || 0}</div>
        </div>

        <div className="rounded-xl border border-border bg-surface p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-semibold uppercase tracking-wider">
              {lang === "vi" ? "Hoạt Động Tốt" : "Healthy & Available"}
            </span>
            <CheckCircle2 className="h-5 w-5 text-emerald-500" />
          </div>
          <div className="mt-2 text-3xl font-extrabold text-emerald-500">{healthyCount}</div>
        </div>

        <div className="rounded-xl border border-border bg-surface p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-semibold uppercase tracking-wider">
              {lang === "vi" ? "Đang Cooldown (403/429)" : "In Cooldown"}
            </span>
            <AlertTriangle className="h-5 w-5 text-amber-500" />
          </div>
          <div className="mt-2 text-3xl font-extrabold text-amber-500">{cooldownCount}</div>
        </div>

        {/* Captcha Solver Card */}
        <div className="rounded-xl border border-border bg-surface p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-semibold uppercase tracking-wider">
              {lang === "vi" ? "Captcha Solver" : "Captcha Solver"}
            </span>
            <Sparkles className="h-5 w-5 text-purple-500" />
          </div>
          <div className="mt-2 flex items-center justify-between">
            <div>
              <div className="text-lg font-bold">
                {captchaStatus?.status === "active"
                  ? `${captchaStatus.provider}`
                  : lang === "vi"
                  ? "Chưa bật"
                  : "Inactive"}
              </div>
              <div className="text-xs text-muted-foreground">
                {captchaStatus?.status === "active"
                  ? `Balance: $${captchaStatus.balance_usd}`
                  : lang === "vi"
                  ? "Cấu hình trong .env"
                  : "Configure in .env"}
              </div>
            </div>
            <button
              onClick={() => void refetchCaptcha()}
              disabled={isTestingCaptcha}
              className="rounded p-1.5 text-muted-foreground hover:bg-accent"
            >
              <RefreshCw className={`h-4 w-4 ${isTestingCaptcha ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>
      </div>

      {/* Proxy List Table */}
      <div className="rounded-xl border border-border bg-surface shadow-sm">
        <div className="flex items-center justify-between border-b border-border p-4">
          <h2 className="text-base font-semibold">
            {lang === "vi" ? "Danh sách Proxy Pool" : "Active Proxy Pool"}
          </h2>
          <span className="text-xs text-muted-foreground font-mono">
            Strategy: {data?.strategy || "least_used"}
          </span>
        </div>

        {isLoading ? (
          <div className="p-8 text-center text-muted-foreground">
            <RefreshCw className="mx-auto h-6 w-6 animate-spin" />
            <p className="mt-2 text-sm">{lang === "vi" ? "Đang tải danh sách proxy..." : "Loading proxies..."}</p>
          </div>
        ) : proxies.length === 0 ? (
          <div className="p-12 text-center text-muted-foreground">
            <ShieldCheck className="mx-auto h-12 w-12 text-muted-foreground/40" />
            <h3 className="mt-4 text-base font-semibold">
              {lang === "vi" ? "Chưa cấu hình Proxy nào" : "No Proxies configured"}
            </h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {lang === "vi"
                ? "Thêm danh sách HTTP / SOCKS5 proxy để kích hoạt cơ chế xoay vòng chống ban IP"
                : "Add HTTP / SOCKS5 proxies to enable defensive IP rotation"}
            </p>
            <button
              onClick={() => setShowAddModal(true)}
              className="mt-4 inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:brightness-110"
            >
              <Plus className="h-4 w-4" />
              {lang === "vi" ? "Thêm Proxy ngay" : "Add Proxies"}
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-border bg-accent/40 text-xs font-semibold uppercase text-muted-foreground">
                <tr>
                  <th className="p-3 pl-4">Proxy URL</th>
                  <th className="p-3">Protocol</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Latency</th>
                  <th className="p-3">Score</th>
                  <th className="p-3">Stats (Pass / Fail)</th>
                  <th className="p-3 pr-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border font-mono text-xs">
                {proxies.map((p, idx) => (
                  <tr key={idx} className="hover:bg-accent/20">
                    <td className="p-3 pl-4 font-semibold text-foreground">{p.url}</td>
                    <td className="p-3 uppercase text-muted-foreground">{p.protocol}</td>
                    <td className="p-3">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium font-sans ${
                          p.status === "healthy"
                            ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                            : p.status === "cooldown"
                            ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                            : "bg-rose-500/10 text-rose-600 dark:text-rose-400"
                        }`}
                      >
                        {p.status === "healthy" && <CheckCircle2 className="h-3 w-3" />}
                        {p.status === "cooldown" && <Clock className="h-3 w-3" />}
                        {p.status === "dead" && <XCircle className="h-3 w-3" />}
                        {p.status}
                        {p.status === "cooldown" && ` (${p.cooldown_remaining_seconds}s)`}
                      </span>
                    </td>
                    <td className="p-3">
                      {p.latency_ms > 0 ? (
                        <span
                          className={
                            p.latency_ms < 500
                              ? "text-emerald-500 font-semibold"
                              : p.latency_ms < 1500
                              ? "text-amber-500 font-semibold"
                              : "text-rose-500 font-semibold"
                          }
                        >
                          {p.latency_ms} ms
                        </span>
                      ) : (
                        <span className="text-muted-foreground">--</span>
                      )}
                    </td>
                    <td className="p-3">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-foreground font-sans">{p.reputation_score}</span>
                        <div className="h-1.5 w-12 overflow-hidden rounded-full bg-accent">
                          <div
                            className="h-full bg-primary"
                            style={{ width: `${Math.min(100, p.reputation_score)}%` }}
                          />
                        </div>
                      </div>
                    </td>
                    <td className="p-3 text-muted-foreground">
                      <span className="text-emerald-500 font-bold">{p.success_count}</span> /{" "}
                      <span className="text-rose-500 font-bold">{p.failure_count}</span>
                    </td>
                    <td className="p-3 pr-4 text-right">
                      <button
                        onClick={() => {
                          if (confirm(lang === "vi" ? "Xác nhận xóa proxy này?" : "Remove this proxy?")) {
                            deleteProxyMutation.mutate(p.url);
                          }
                        }}
                        className="rounded p-1 text-muted-foreground hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Add Proxy Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <div className="max-w-lg w-full rounded-2xl border border-border bg-surface p-6 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold">{lang === "vi" ? "Thêm Proxy Pool" : "Add Proxies to Pool"}</h3>
              <button
                onClick={() => setShowAddModal(false)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                ✕
              </button>
            </div>

            <p className="mt-2 text-sm text-muted-foreground">
              {lang === "vi"
                ? "Nhập danh sách proxy (mỗi dòng một proxy hoặc phân tách bởi dấu phẩy). Hỗ trợ HTTP, HTTPS, SOCKS5."
                : "Enter proxy URLs (one per line or comma-separated). Supports HTTP, HTTPS, SOCKS5."}
            </p>

            <div className="mt-4">
              <textarea
                value={newProxiesText}
                onChange={(e) => setNewProxiesText(e.target.value)}
                placeholder={
                  "http://user:pass@192.168.1.1:8080\nsocks5://10.0.0.1:1080\nhttp://proxy.example.com:3128"
                }
                rows={6}
                className="w-full rounded-lg border border-border bg-surface-raised p-3 font-mono text-xs focus:border-primary focus:outline-none"
              />
            </div>

            <div className="mt-6 flex justify-end gap-2">
              <button
                onClick={() => setShowAddModal(false)}
                className="rounded-md border border-border px-4 py-2 text-sm font-medium hover:bg-accent"
              >
                {lang === "vi" ? "Hủy" : "Cancel"}
              </button>
              <button
                onClick={() => {
                  const list = newProxiesText
                    .split(/[\n,]/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                  if (list.length === 0) {
                    toast.error(lang === "vi" ? "Vui lòng nhập ít nhất 1 proxy" : "Please enter at least 1 proxy");
                    return;
                  }
                  addProxiesMutation.mutate(list);
                }}
                disabled={addProxiesMutation.isPending}
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:brightness-110 disabled:opacity-50"
              >
                {addProxiesMutation.isPending
                  ? lang === "vi"
                    ? "Đang lưu..."
                    : "Saving..."
                  : lang === "vi"
                  ? "Lưu Proxy"
                  : "Save Proxies"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
