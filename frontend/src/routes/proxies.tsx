import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  ShieldCheck,
  Zap,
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

import { useLang } from "@/lib/i18n";
import { api, describeApiError } from "@/lib/api-client";
import { Topbar } from "@/components/app-shell";
import { KpiCard } from "@/components/kpi-card";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { AdminGuard } from "@/components/admin-guard";

export const Route = createFileRoute("/proxies")({
  component: () => (
    <AdminGuard>
      <ProxiesRoute />
    </AdminGuard>
  ),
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
  const lang = useLang();
  const queryClient = useQueryClient();
  const [newProxiesText, setNewProxiesText] = useState("");
  const [showAddModal, setShowAddModal] = useState(false);
  const [proxyToRemove, setProxyToRemove] = useState<string | null>(null);

  const { data, isLoading } = useQuery<ProxyPoolResponse>({
    queryKey: ["proxy-pool"],
    queryFn: async () => {
      const res = await api.get<ProxyPoolResponse>("/api/v1/proxies");
      return res.data;
    },
    refetchInterval: 15000,
    refetchOnWindowFocus: false,
    staleTime: 10000,
  });

  const { data: captchaStatus } = useQuery({
    queryKey: ["captcha-status"],
    queryFn: async () => {
      try {
        const res = await api.post<Record<string, unknown>>("/api/v1/captcha/test");
        return res.data;
      } catch (err: unknown) {
        const apiErr = err as { status?: number; message?: string };
        if (apiErr?.status === 400 || apiErr?.status === 404) {
          return { status: "not_configured", message: "Chưa cấu hình Captcha Solver" };
        }
        return { status: "error", message: apiErr?.message || "Lỗi kết nối máy chủ" };
      }
    },
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });

  const testProxiesMutation = useMutation({
    mutationFn: async () => {
      const res = await api.post<{ total: number; healthy_count: number }>("/api/v1/proxies/test");
      return res.data;
    },
    onSuccess: (data) => {
      toast.success(
        lang === "vi"
          ? `Đã test ${data.total} proxy (${data.healthy_count} hoạt động tốt)`
          : `Tested ${data.total} proxies (${data.healthy_count} healthy)`,
      );
      void queryClient.invalidateQueries({ queryKey: ["proxy-pool"] });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const addProxiesMutation = useMutation({
    mutationFn: async (proxies: string[]) => {
      const res = await api.post<{ added_count: number }>("/api/v1/proxies", { proxies });
      return res.data;
    },
    onSuccess: (data) => {
      toast.success(
        lang === "vi" ? `Đã thêm ${data.added_count} proxy` : `Added ${data.added_count} proxies`,
      );
      setNewProxiesText("");
      setShowAddModal(false);
      void queryClient.invalidateQueries({ queryKey: ["proxy-pool"] });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const deleteProxyMutation = useMutation({
    mutationFn: async (url: string) => {
      const res = await api.delete<Record<string, unknown>>("/api/v1/proxies", { body: { url } });
      return res.data;
    },
    onSuccess: () => {
      toast.success(lang === "vi" ? "Đã xóa proxy" : "Proxy removed");
      void queryClient.invalidateQueries({ queryKey: ["proxy-pool"] });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const proxies = data?.proxies || [];
  const healthyCount = proxies.filter((p) => p.status === "healthy").length;
  const cooldownCount = proxies.filter((p) => p.status === "cooldown").length;
  const deadCount = proxies.filter((p) => p.status === "dead").length;

  return (
    <>
      <Topbar
        title="Proxies & Anti-Bot"
        subtitle={`${proxies.length} proxies · ${healthyCount} healthy · ${cooldownCount} cooldown · ${deadCount} dead`}
        actions={
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => testProxiesMutation.mutate()}
              disabled={testProxiesMutation.isPending || proxies.length === 0}
            >
              <Zap
                className={`h-3.5 w-3.5 text-warn ${testProxiesMutation.isPending ? "animate-spin" : ""}`}
              />{" "}
              {lang === "vi" ? "Test Ping" : "Test Ping"}
            </Button>
            <Button size="sm" onClick={() => setShowAddModal(true)}>
              <Plus className="h-3.5 w-3.5" />
              {lang === "vi" ? "Thêm Proxy" : "Add Proxy"}
            </Button>
          </div>
        }
      />

      <div className="page-container">
        {/* Overview Cards */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <KpiCard
            label={lang === "vi" ? "Tổng Proxy Trong Pool" : "Total Proxies"}
            icon={<Layers className="h-4 w-4" />}
            value={data?.total_count || 0}
            note={lang === "vi" ? "proxy trong danh sách" : "configured proxies"}
            accent="signal"
          />
          <KpiCard
            label={lang === "vi" ? "Hoạt Động Tốt" : "Healthy & Available"}
            icon={<CheckCircle2 className="h-4 w-4" />}
            value={healthyCount}
            note={lang === "vi" ? "sẵn sàng định tuyến" : "ready for scraping"}
            accent="success"
          />
          <KpiCard
            label={lang === "vi" ? "Đang Cooldown (403/429)" : "In Cooldown"}
            icon={<AlertTriangle className="h-4 w-4" />}
            value={cooldownCount}
            note={lang === "vi" ? "tạm dừng xoay vòng" : "backed off temporarily"}
            accent="warn"
          />
          <KpiCard
            label={lang === "vi" ? "Captcha Solver" : "Captcha Solver"}
            icon={<Sparkles className="h-4 w-4" />}
            value={
              captchaStatus?.status === "active"
                ? String(captchaStatus.provider ?? "")
                : lang === "vi"
                  ? "Chưa bật"
                  : "Inactive"
            }
            note={
              captchaStatus?.status === "active"
                ? `Balance: $${captchaStatus.balance_usd}`
                : lang === "vi"
                  ? "Cấu hình trong .env"
                  : "Configure in .env"
            }
            accent="primary"
          />
        </div>

        {/* Proxy List Table */}
        <div className="panel">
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
              <p className="mt-2 text-sm">
                {lang === "vi" ? "Đang tải danh sách proxy..." : "Loading proxies..."}
              </p>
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
                className="touch-44 mt-4 inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:brightness-110"
              >
                <Plus className="h-4 w-4" />
                {lang === "vi" ? "Thêm Proxy ngay" : "Add Proxies"}
              </button>
            </div>
          ) : (
            <div className="scroll-x">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-border bg-accent/40 data-label">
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
                    <tr key={p.url || idx} className="hover:bg-accent/20">
                      <td className="p-3 pl-4 font-semibold text-foreground">{p.url}</td>
                      <td className="p-3 uppercase text-muted-foreground">{p.protocol}</td>
                      <td className="p-3">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium font-sans ${
                            p.status === "healthy"
                              ? "bg-success/10 text-success"
                              : p.status === "cooldown"
                                ? "bg-warn/10 text-warn"
                                : "bg-destructive/10 text-destructive"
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
                                ? "text-success font-semibold"
                                : p.latency_ms < 1500
                                  ? "text-warn font-semibold"
                                  : "text-destructive font-semibold"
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
                          <span className="font-bold text-foreground font-sans">
                            {p.reputation_score}
                          </span>
                          <div className="h-1.5 w-12 overflow-hidden rounded-full bg-accent">
                            <div
                              className="h-full bg-primary"
                              style={{ width: `${Math.min(100, p.reputation_score)}%` }}
                            />
                          </div>
                        </div>
                      </td>
                      <td className="p-3 text-muted-foreground">
                        <span className="text-success font-bold">{p.success_count}</span> /{" "}
                        <span className="text-destructive font-bold">{p.failure_count}</span>
                      </td>
                      <td className="p-3 pr-4 text-right">
                        <button
                          onClick={() => setProxyToRemove(p.url)}
                          aria-label={lang === "vi" ? "Xóa proxy" : "Remove proxy"}
                          className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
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
            <div className="safe-bottom max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto rounded-2xl border border-border bg-surface p-4 shadow-2xl sm:p-6">
              <div className="flex items-center justify-between gap-3">
                <h3 className="section-heading">
                  {lang === "vi" ? "Thêm Proxy Pool" : "Add Proxies to Pool"}
                </h3>
                <button
                  onClick={() => setShowAddModal(false)}
                  aria-label={lang === "vi" ? "Đóng" : "Close"}
                  className="touch-44 grid h-9 w-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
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
                  className="w-full rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs focus:border-primary focus:outline-none"
                />
              </div>

              <div className="mt-6 flex justify-end gap-2">
                <button
                  onClick={() => setShowAddModal(false)}
                  className="touch-44 rounded-md border border-border px-4 py-2 text-sm font-medium hover:bg-accent"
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
                      toast.error(
                        lang === "vi"
                          ? "Vui lòng nhập ít nhất 1 proxy"
                          : "Please enter at least 1 proxy",
                      );
                      return;
                    }
                    addProxiesMutation.mutate(list);
                  }}
                  disabled={addProxiesMutation.isPending}
                  className="touch-44 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:brightness-110 disabled:opacity-50"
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
        <ConfirmDialog
          open={proxyToRemove !== null}
          onOpenChange={(open) => {
            if (!open) setProxyToRemove(null);
          }}
          title={lang === "vi" ? "Xác nhận xóa proxy?" : "Remove this proxy?"}
          description={proxyToRemove ?? ""}
          confirmLabel={lang === "vi" ? "Xóa" : "Remove"}
          cancelLabel={lang === "vi" ? "Hủy" : "Cancel"}
          destructive
          loading={deleteProxyMutation.isPending}
          onConfirm={() => {
            if (!proxyToRemove) return;
            deleteProxyMutation.mutate(proxyToRemove, {
              onSettled: () => setProxyToRemove(null),
            });
          }}
        />
      </div>
    </>
  );
}
